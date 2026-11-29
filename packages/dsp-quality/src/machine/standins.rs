//! Set up the voice adapter's stand-ins and the module's initial memory.

use super::{
    FRAME, Layout, MachineBuild, MachineSpec, REC, RECORDS, RELEASE, SLOTS, TABLE, TYPE_CACHE, nw,
};

const ROW_WORDS: u32 = 24;
const SLOT_WORDS: u32 = 16;

pub(super) fn initial_pokes(
    spec: &MachineSpec,
    built: &MachineBuild,
    fill: impl Fn(u32) -> u32,
) -> Result<Vec<(u32, u32)>, String> {
    let pc = |name: &str| built.pc(name);
    let mut pokes = Vec::new();
    for (address, n) in [
        (FRAME, 1024),
        (TYPE_CACHE, 8),
        (RELEASE, 8),
        (RECORDS, nw(32 * REC)),
        (TABLE, 2 * ROW_WORDS),
        (SLOTS, SLOT_WORDS),
    ] {
        pokes.extend((0..n).map(|i| (nw(address) + i, 0)));
    }
    pokes.extend([
        (nw(TABLE), spec.machine_type),
        (nw(TABLE) + 1, pc(&spec.entry)?),
        (nw(SLOTS), pc("_dv_run")?),
    ]);
    if spec.layout == Layout::Track {
        pokes.push((nw(SLOTS) + 1, pc("_dv_unpack_run")?));
    }
    for p in &spec.params {
        if !p.stock && p.lo <= p.hi && p.hi <= 0xffff {
            pokes.push((nw(TABLE) + 2 + p.knob, p.lo | (p.hi << 16)));
        }
    }
    if let Some(note_on) = &spec.note_on {
        let latched = spec
            .params
            .iter()
            .filter_map(|p| p.latched_word)
            .fold(0_u32, |mask, word| mask | (1 << (word % 32)));
        pokes.extend([
            (nw(TABLE) + 16, pc(note_on)?),
            (nw(TABLE) + 17, built.state),
            (nw(TABLE) + 18, built.stride),
            (nw(TABLE) + 19, built.clear),
            (nw(TABLE) + 22, latched),
        ]);
    }
    for init in &built.inits {
        pokes.extend(init.bytes.chunks_exact(4).enumerate().map(|(i, bytes)| {
            let addr = nw(init.address) + i as u32;
            let word = if init.bss {
                fill(addr)
            } else {
                u32::from_le_bytes(bytes.try_into().unwrap())
            };
            (addr, word)
        }));
    }
    Ok(pokes)
}
