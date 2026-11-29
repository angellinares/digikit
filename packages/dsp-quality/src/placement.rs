//! Place SHARC objects and link them against the rig’s stock hook stand-ins.

use patchkit::build::{
    sharc::{expand_includes, include_dirs},
    sharc_obj::{Obj, assemble, link_json, object_json},
};
use patchkit::error::{hex, unhex};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};

const CODE_BASE: u32 = 0xb9_0000;
pub(crate) const STOCK_BP: u32 = 0xb9_f000;
pub(crate) const RETURN_SW: u32 = 0xb9_f100;
const DATA_BASE: u32 = 0x200a_0000;
pub(crate) const DATA_END: u32 = 0x2010_0000;
pub(crate) const SW_ALIAS_BASE: u32 = 0x2800_0000;
pub(crate) const TABLE: u32 = 0x2009_a000;
pub(crate) const STACK: u32 = 0x2009_c000;
pub(crate) const SLOTS: u32 = 0x2009_d780;
pub(crate) const FX_MASTER: u32 = 0x2009_e000;
pub(crate) const FX_RETURN: u32 = 0x2009_e400;
pub(crate) const FX_SLOTMAP: u32 = 0x2009_e800;
pub(crate) const FX_FADETAB: u32 = FX_SLOTMAP + 0x20;
pub(crate) const FX_TRACKBUS: u32 = 0x2009_f000;
pub(crate) const AUTO_STATE_BYTES: u32 = 4096;
const AUTO_STATES: u32 = 4;

pub(crate) struct Init {
    pub(crate) address: u32,
    pub(crate) bytes: Vec<u8>,
    pub(crate) bss: bool,
}

pub(crate) struct FxBuild {
    pub(crate) code: Vec<(u32, Vec<u8>)>,
    pub(crate) inits: Vec<Init>,
    pub(crate) module_code: Vec<(u32, u32)>,
    pub(crate) module_data: Vec<(u32, u32)>,
    data: HashMap<String, u32>,
    symbols: HashMap<String, u32>,
    hash: String,
}

impl FxBuild {
    pub(crate) fn load(root: &Path, device: &str, sources: &[PathBuf]) -> Result<Self, String> {
        if sources.is_empty() {
            return Err("the effect has no DSP sources".into());
        }
        let adapter = hook_sources(&root.join("runtime/platform/fx"), device)?;
        let dispatch = hook_sources(&root.join("services/fx/dks"), device)?;
        if adapter.len() != 2 || dispatch.len() != 1 {
            return Err(format!(
                "expected two FX adapter sources and one FX dispatch source for {device}"
            ));
        }
        let module_start = adapter.len() + dispatch.len();
        let objects = adapter
            .into_iter()
            .chain(dispatch)
            .chain(sources.iter().map(|file| root.join(file)))
            .map(|file| load_object(root, &file))
            .collect::<Result<Vec<_>, _>>()?;

        let mut layout = DataLayout::place(&objects)?;
        let mut module_data = layout.ranges[module_start..]
            .iter()
            .flatten()
            .copied()
            .collect::<Vec<_>>();
        // Retain the original rig's four auto-states and step word for placement and hashing.
        for i in 0..AUTO_STATES {
            layout.data.insert(format!("_fx_auto_state{i}"), layout.end);
            module_data.push((layout.end, AUTO_STATE_BYTES));
            layout.add_init(vec![0; AUTO_STATE_BYTES as usize], true)?;
        }
        layout.data.insert("_dk_step".into(), layout.end);
        module_data.push((layout.end, 4));
        layout.add_init(vec![0; 4], true)?;
        let externs = [
            ("_fx_table", TABLE),
            ("_fx_master", FX_MASTER),
            ("_dl_slots", SLOTS),
            ("_fx_back", STOCK_BP),
            ("_fxs_back", STOCK_BP),
            ("_fxs_trackbus", FX_TRACKBUS),
            ("_fxs_return", FX_RETURN),
            ("_fxs_slotbus", FX_TRACKBUS),
            ("_fxs_slotmap", FX_SLOTMAP),
            ("_fxs_fadetab", FX_FADETAB),
        ];
        let code = CodeLayout::place(&objects)?;
        let (bytes, hash) = code.link(&objects, externs, &layout)?;
        Ok(Self {
            code: bytes,
            inits: layout.inits,
            module_code: code.ranges[module_start..].to_vec(),
            module_data,
            data: layout.data,
            symbols: code.symbols,
            hash,
        })
    }

    pub(crate) fn hash(&self) -> String {
        self.hash.clone()
    }

    pub(crate) fn pc(&self, name: &str) -> Result<u32, String> {
        self.symbols
            .get(name)
            .copied()
            .ok_or_else(|| format!("no FX code symbol {name}"))
    }

    pub(crate) fn data(&self, name: &str) -> Result<u32, String> {
        self.data
            .get(name)
            .copied()
            .ok_or_else(|| format!("no FX data symbol {name}"))
    }
}

pub(crate) type AddressRanges = Vec<(u32, u32)>;
pub(crate) type CodeBytes = Vec<(u32, Vec<u8>)>;

pub(crate) struct DataLayout {
    pub(crate) data: HashMap<String, u32>,
    pub(crate) inits: Vec<Init>,
    /// Each object's data ranges, as (byte address, byte length).
    pub(crate) ranges: Vec<AddressRanges>,
    pub(crate) end: u32,
}

impl DataLayout {
    pub(crate) fn place(objects: &[Object]) -> Result<Self, String> {
        let mut layout = Self {
            data: HashMap::new(),
            inits: Vec::new(),
            ranges: Vec::new(),
            end: DATA_BASE,
        };
        for object in objects {
            layout.place_object(&object.metadata)?;
        }
        Ok(layout)
    }

    fn place_object(&mut self, object: &Value) -> Result<(), String> {
        let mut sections = HashMap::new();
        let mut ranges = Vec::new();
        // Match the source rig's Patchkit CLI, whose JSON maps are emitted in key order.
        for (name, values) in entries(&object["data"])?.iter().collect::<BTreeMap<_, _>>() {
            let bytes = unhex(string(&values[0])?).map_err(|error| error.to_string())?;
            let bss = values[2].as_bool().ok_or("missing SHARC data BSS flag")?;
            sections.insert(name.as_str(), self.end);
            ranges.push((self.end, bytes.len() as u32));
            self.add_init(bytes, bss)?;
        }
        for (name, values) in entries(&object["data_symbols"])? {
            let section = string(&values[0])?;
            let start = sections
                .get(section)
                .ok_or_else(|| format!("no SHARC data section {section}"))?;
            self.data.insert(name.clone(), start + number(&values[1])?);
        }
        self.ranges.push(ranges);
        Ok(())
    }

    pub(crate) fn add_init(&mut self, bytes: Vec<u8>, bss: bool) -> Result<(), String> {
        let len = u32::try_from(bytes.len()).map_err(|_| "SHARC data exceeds rig L2")?;
        if len > DATA_END.saturating_sub(self.end) {
            return Err(format!("SHARC data exceeds rig L2 at {:#x}", self.end));
        }
        self.inits.push(Init {
            address: self.end,
            bytes,
            bss,
        });
        self.end += (len + 3) & !3;
        Ok(())
    }
}

pub(crate) struct CodeLayout {
    /// Each object's code range in short words, as (first PC, end PC).
    pub(crate) ranges: AddressRanges,
    pub(crate) symbols: HashMap<String, u32>,
}

impl CodeLayout {
    pub(crate) fn place(objects: &[Object]) -> Result<Self, String> {
        let mut ranges = Vec::new();
        let mut symbols = HashMap::new();
        let mut base = CODE_BASE;
        for object in objects {
            let parcels = string(&object.metadata["section"])?.len() as u32 / 4;
            for (name, value) in entries(&object.metadata["symbols"])? {
                symbols.insert(name.clone(), base + number(&value[0])?);
            }
            ranges.push((base, base + parcels));
            base += (parcels + 0xff) & !0xff;
        }
        if base > STOCK_BP {
            return Err(format!("SHARC code ends at {base:#x}, past the stand-ins"));
        }
        Ok(Self { ranges, symbols })
    }

    pub(crate) fn link<'a>(
        &self,
        objects: &[Object],
        stand_ins: impl IntoIterator<Item = (&'a str, u32)>,
        layout: &DataLayout,
    ) -> Result<(CodeBytes, String), String> {
        let externs = stand_ins
            .into_iter()
            .map(|(name, value)| (name.to_owned(), value))
            .chain(
                layout
                    .data
                    .iter()
                    .map(|(name, &value)| (name.clone(), value)),
            )
            .chain(
                self.symbols
                    .iter()
                    .map(|(name, &value)| (name.clone(), value)),
            )
            .map(|(name, value)| (name, i64::from(value)))
            .collect();

        let mut code = Vec::new();
        let mut digest = Sha256::new();
        for (object, &(base, _)) in objects.iter().zip(&self.ranges) {
            let linked = link_json(&object.object, i64::from(base), &externs)
                .map_err(|error| format!("{}: {error}", object.file.display()))?;
            let boot = string(&linked["code_boot"])?;
            digest.update(format!("code:{base}:{boot}\n"));
            let bytes = unhex(boot).map_err(|error| error.to_string())?;
            code.push((SW_ALIAS_BASE + 2 * base, bytes));
        }
        for init in &layout.inits {
            digest.update(format!(
                "data:{}:{}:{}\n",
                init.address,
                init.bytes.len(),
                init.bss
            ));
            digest.update(&init.bytes);
        }
        Ok((code, hex(&digest.finalize())))
    }
}

pub(crate) struct Object {
    file: PathBuf,
    object: Obj,
    metadata: Value,
}

pub(crate) fn load_object(root: &Path, file: &Path) -> Result<Object, String> {
    let parent = source_dir(file)?;
    let module = parent
        .ancestors()
        .find(|dir| dir.join("module.toml").is_file());
    assemble_source(root, file, module)
}

pub(crate) fn assemble_source(
    root: &Path,
    file: &Path,
    module: Option<&Path>,
) -> Result<Object, String> {
    let read = fs::read_to_string(file).map_err(|error| format!("{}: {error}", file.display()))?;
    let mut dirs = module.map_or_else(
        || vec![root.join("sdk/dsp/contract"), root.join("sdk")],
        |module| include_dirs(root, module),
    );
    dirs.push(source_dir(file)?.to_path_buf());
    // The TS rig expands includes alone before assembly, through Patchkit's sharc inc path.
    let text =
        expand_includes(&read, &dirs, 0).map_err(|error| format!("{}: {error}", file.display()))?;
    let object = assemble(&text).map_err(|error| format!("{}: {error}", file.display()))?;
    let metadata = object_json(&object);
    Ok(Object {
        file: file.to_path_buf(),
        object,
        metadata,
    })
}

fn source_dir(file: &Path) -> Result<&Path, String> {
    file.parent()
        .ok_or_else(|| format!("{} has no source directory", file.display()))
}

pub(crate) fn hook_sources(dir: &Path, device: &str) -> Result<Vec<PathBuf>, String> {
    let path = dir.join("module.toml");
    let text = fs::read_to_string(&path).map_err(|error| format!("{}: {error}", path.display()))?;
    let manifest = text
        .parse::<toml::Table>()
        .map_err(|error| format!("{}: {error}", path.display()))?;
    let objects = manifest
        .get("object")
        .and_then(toml::Value::as_array)
        .ok_or_else(|| format!("{}: no objects", path.display()))?;
    let mut files = Vec::new();
    for object in objects {
        if object.get("place").and_then(toml::Value::as_str) != Some("dsp.l2") {
            continue;
        }
        if let Some(devices) = object.get("devices").and_then(toml::Value::as_array)
            && !devices.is_empty()
            && !devices.iter().any(|value| value.as_str() == Some(device))
        {
            continue;
        }
        for source in object
            .get("sources")
            .and_then(toml::Value::as_array)
            .ok_or_else(|| format!("{}: DSP object has no sources", path.display()))?
        {
            let name = source
                .as_str()
                .ok_or_else(|| format!("{}: invalid DSP source", path.display()))?;
            files.push(dir.join(name));
        }
    }
    Ok(files)
}

fn entries(value: &Value) -> Result<&serde_json::Map<String, Value>, String> {
    value
        .as_object()
        .ok_or_else(|| "expected a SHARC object metadata map".into())
}

fn string(value: &Value) -> Result<&str, String> {
    value
        .as_str()
        .ok_or_else(|| "expected a string in SHARC object metadata".into())
}

fn number(value: &Value) -> Result<u32, String> {
    value
        .as_u64()
        .and_then(|n| u32::try_from(n).ok())
        .ok_or_else(|| "expected a u32 in SHARC object metadata".into())
}
