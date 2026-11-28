//! Place the voice adapter, its dispatch and the module's DSP in the machine rig.

use super::spec::{Layout, MachineSpec};
use crate::placement::{
    AddressRanges, CodeBytes, CodeLayout, DATA_END, DataLayout, Init, SLOTS, STOCK_BP, TABLE,
    assemble_source, hook_sources, load_object,
};
use std::{collections::HashMap, path::Path};

pub(crate) const TYPE_CACHE: u32 = 0x2009_1000;
pub(crate) const FRAME: u32 = 0x2009_2000;
pub(crate) const DIAG: u32 = 0x2009_d000;
pub(crate) const RELEASE: u32 = DIAG + 0x800;
pub(crate) const PARAM_REC: u32 = 0x2506ec;
pub(crate) const UNPACK_BP: u32 = 0xb9_f010;

// The slot adapter's stereo hooks name these stock symbols. Their synthetic PCs
// follow the order of the source rig so relocations and linked byte hashes match.
const STEREO_STAND_INS: &[&str] = &[
    "_gs_fo_stock",
    "_gs_fo_reset_stock",
    "_gs_uy_stock",
    "_gs_uy_reset_stock",
    "_gs_gain_stock",
    "_gs_c5_stock",
    "_gs_held_stock",
    "_gs_shaper_stock",
    "_gs_case1_stock",
    "_gs_case2_stock",
    "_gs_case3_stock",
    "_gs_ring_stock",
    "_gs_held_reset_stock",
    "_gs_case1_reset_stock",
    "_gs_case2_reset_stock",
    "_gs_case3_reset_stock",
    "_gs_ring_reset_stock",
    "_gs_case5_reset_stock",
    "_gs_engine_base",
    "_gs_pan_cont",
    "_gs_pan_end",
    "_gs_pre_cont",
];

pub(crate) struct MachineBuild {
    pub(crate) code: CodeBytes,
    pub(crate) inits: Vec<Init>,
    pub(crate) data: HashMap<String, u32>,
    pub(crate) symbols: HashMap<String, u32>,
    pub(crate) module_code: AddressRanges,
    pub(crate) module_data: AddressRanges,
    pub(crate) wrapper_data: AddressRanges,
    pub(crate) state: u32,
    pub(crate) stride: u32,
    pub(crate) clear: u32,
    pub(crate) desc: Vec<u32>,
    hash: String,
}

impl MachineBuild {
    pub(crate) fn load(root: &Path, spec: &MachineSpec) -> Result<Self, String> {
        let adapter = hook_sources(&root.join("runtime/platform/dsp-voice"), &spec.device)?;
        let dispatch = hook_sources(&root.join("services/machines/dks"), &spec.device)?;
        if adapter.is_empty() || dispatch.is_empty() {
            return Err(format!("missing machine wrapper for {}", spec.device));
        }
        let module_start = adapter.len() + dispatch.len();
        let objects = adapter
            .iter()
            .chain(&dispatch)
            .map(|file| load_object(root, file))
            .chain(
                spec.sources
                    .iter()
                    .map(|file| assemble_source(root, file, Some(&spec.dir))),
            )
            .collect::<Result<Vec<_>, _>>()?;

        let mut layout = DataLayout::place(&objects)?;
        let (desc, state, stride, clear) = reserve_state(spec, &mut layout)?;

        let fixed = [
            ("_fw_type_cache", TYPE_CACHE),
            ("_fw_render_next", STOCK_BP),
            ("_fw_frame", FRAME),
            ("_fw_param_rec", PARAM_REC),
            ("_fw_release_latch", RELEASE),
            ("_fw_unpack", UNPACK_BP),
            ("_dv_table", TABLE),
            ("_dl_slots", SLOTS),
        ];
        let stereo = match spec.layout {
            Layout::Track => &[][..],
            Layout::Slot => STEREO_STAND_INS,
        };
        let externs = fixed.into_iter().chain(
            stereo
                .iter()
                .enumerate()
                .map(|(i, &name)| (name, STOCK_BP + 0x10 + 4 * i as u32)),
        );
        let code = CodeLayout::place(&objects)?;
        let (bytes, hash) = code.link(&objects, externs, &layout)?;

        Ok(Self {
            code: bytes,
            inits: layout.inits,
            data: layout.data,
            symbols: code.symbols,
            module_code: code.ranges[module_start..].to_vec(),
            module_data: layout.ranges[module_start..]
                .iter()
                .flatten()
                .copied()
                .collect(),
            wrapper_data: layout.ranges[..module_start]
                .iter()
                .flatten()
                .copied()
                .collect(),
            state,
            stride,
            clear,
            desc,
            hash,
        })
    }

    pub(crate) fn hash(&self) -> &str {
        &self.hash
    }

    pub(crate) fn pc(&self, name: &str) -> Result<u32, String> {
        self.symbols
            .get(name)
            .copied()
            .ok_or_else(|| format!("no machine code symbol {name}"))
    }
}

fn reserve_state(
    spec: &MachineSpec,
    layout: &mut DataLayout,
) -> Result<(Vec<u32>, u32, u32, u32), String> {
    let Some(symbol) = &spec.desc else {
        return Ok((Vec::new(), 0, 0, 0));
    };
    let address = *layout
        .data
        .get(symbol)
        .ok_or_else(|| format!("{}: no data symbol {symbol}", spec.module))?;
    let desc = layout
        .inits
        .iter()
        .find_map(|init| {
            let offset = address.checked_sub(init.address)? as usize;
            init.bytes.get(offset..offset + 32)
        })
        .map(|bytes| {
            bytes
                .chunks_exact(4)
                .map(|word| u32::from_le_bytes(word.try_into().unwrap()))
                .collect::<Vec<_>>()
        })
        .filter(|desc| desc[0] == 0x444b_4d41)
        .ok_or_else(|| format!("{}: {symbol} is no dk_machine_desc", spec.module))?;

    let error = || format!("{}: voice states exceed rig L2", spec.module);
    let stride = desc[4].checked_next_multiple_of(8).ok_or_else(error)?;
    let state = layout.end.next_multiple_of(8);
    let bytes = desc[3]
        .checked_mul(stride)
        .filter(|bytes| *bytes <= DATA_END - state)
        .ok_or_else(error)?;
    let clear = desc[5];
    layout.end = state;
    layout.add_init(vec![0; bytes as usize], true)?;
    Ok((desc, state, stride, clear))
}
