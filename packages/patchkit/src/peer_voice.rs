//! Pack the voice of one peer machine (the SDK machine contract, `<dk/gen/machine.h>`) into the
//! device-bound processor section. The peer voice host (runtime/platform/peer-audio) reads it.
//!
//! The object is C compiled for the ColdFire: one text section of position-independent code with no
//! relocation, the global text symbols `<c>_note_on` and `<c>_render` (`c` is the `dsp` of the
//! `[[machine]]` entry, else its id with `-` as `_`, as for the SHARC symbols without the leading
//! underscore) and a global `<c>_desc`, the `dk_machine_desc`, in one data section that is not
//! copied. A voice that plays samples also exports a global `<c>_pool`, a `dk_voice_pool` (`<dk/host/sample_store.h>`: two words, the byte offset of
//! its sample pool table in the state of each voice and the number of entries), next to `<c>_desc`; a voice with parameter defaults exports `<c>_defaults`, a
//! `dk_voice_defaults` (`<dk/host/voice_defaults.h>`: eight words, a default or -1 for none), packed as the value << 8 that the peer reads a parameter as. The payload is the
//! 88-byte header of `payload.h` (all words big-endian) and the code.

use crate::dko::Dko;
use crate::{error::*, major3::Sections, module::Module, register};
use dkneeds::machine as sdk;

pub const PLACE: &str = "peer.voice";
pub const MAGIC: u32 = u32::from_be_bytes(*b"DKPV");
pub const ABI: u32 = 3;
pub const HEADER_BYTES: usize = 88;
/// The parameters that carry a default word (`DK_MAX_PARAMS`).
pub const DEFAULTS: usize = 8;
/// A default word of a parameter with none: it reads its knob word from the start.
pub const NO_DEFAULT: u32 = u32::MAX;
/// The most a default can be: a default << 8 is a knob halfword.
pub const DEFAULT_MAX: u32 = 255;
/// The size of a `dk_sample_pool_entry` (`<dk/sample/pool.h>`): the table of a voice holds `pool_entries` of them.
pub const POOL_ENTRY_BYTES: u32 = 32;
/// The code a voice slot holds (`voice_code_bytes` of `[adapter.peer_audio]`).
pub const MAX_CODE_BYTES: usize = 0x2000;

/// The header of a packed voice.
#[derive(Debug, PartialEq, Eq)]
pub struct Header {
    pub device: u32,
    pub machine_key: u32,
    pub note_on: u32,
    pub render: u32,
    pub contract: u32,
    pub n_params: u32,
    pub voices: u32,
    pub state_bytes: u32,
    pub state_clear_bytes: u32,
    pub code_bytes: u32,
    /// The sample pool table inside the state of each voice: its byte offset and entries. 0 and 0: no pool.
    pub pool_offset: u32,
    pub pool_entries: u32,
    /// The default of each parameter as the peer reads it (value << 8), or `NO_DEFAULT`.
    pub defaults: [u32; DEFAULTS],
}

impl Header {
    fn words(&self) -> [u32; HEADER_BYTES / 4] {
        let [d0, d1, d2, d3, d4, d5, d6, d7] = self.defaults;
        [
            MAGIC,
            ABI,
            self.device,
            self.machine_key,
            self.note_on,
            self.render,
            self.contract,
            self.n_params,
            self.voices,
            self.state_bytes,
            self.state_clear_bytes,
            self.code_bytes,
            self.pool_offset,
            self.pool_entries,
            d0,
            d1,
            d2,
            d3,
            d4,
            d5,
            d6,
            d7,
        ]
    }

    pub fn encode(&self) -> Vec<u8> {
        self.words().iter().flat_map(|w| w.to_be_bytes()).collect()
    }

    /// Reads and checks a packed voice: the header and a code length that matches the section.
    /// Returns the header and the code.
    pub fn parse(section: &[u8]) -> Result<(Header, &[u8])> {
        let word = |i: usize| {
            section
                .get(4 * i..4 * i + 4)
                .map(|b| u32::from_be_bytes(b.try_into().unwrap()))
                .ok_or_else(|| err!("peer voice: shorter than its header"))
        };
        if word(0)? != MAGIC || word(1)? != ABI {
            return Err(err!("peer voice: bad magic or unsupported ABI"));
        }
        let header = Header {
            device: word(2)?,
            machine_key: word(3)?,
            note_on: word(4)?,
            render: word(5)?,
            contract: word(6)?,
            n_params: word(7)?,
            voices: word(8)?,
            state_bytes: word(9)?,
            state_clear_bytes: word(10)?,
            code_bytes: word(11)?,
            pool_offset: word(12)?,
            pool_entries: word(13)?,
            defaults: {
                let mut d = [0; DEFAULTS];
                for (n, slot) in d.iter_mut().enumerate() {
                    *slot = word(14 + n)?;
                }
                d
            },
        };
        let code = &section[HEADER_BYTES..];
        if code.len() != header.code_bytes as usize || !valid_code_len(code.len()) {
            return Err(err!(
                "peer voice: the code length does not match its header"
            ));
        }
        if [header.note_on, header.render]
            .iter()
            .any(|e| *e >= header.code_bytes || e % 2 != 0)
        {
            return Err(err!("peer voice: an entry is outside the code or odd"));
        }
        pool_fits(
            header.pool_offset,
            header.pool_entries,
            header.state_bytes,
            header.state_clear_bytes,
        )
        .map_err(|why| err!("peer voice: {why}"))?;
        defaults_fit(&header.defaults, header.n_params).map_err(|why| err!("peer voice: {why}"))?;
        Ok((header, code))
    }
}

/// The sample pool table of a voice (`payload.h`): no pool is 0 and 0; else whole words, outside the bytes that note_on clears and inside the state.
fn pool_fits(
    offset: u32,
    entries: u32,
    state_bytes: u32,
    clear_bytes: u32,
) -> std::result::Result<(), String> {
    if entries == 0 {
        return if offset == 0 {
            Ok(())
        } else {
            Err("a pool offset without entries".into())
        };
    }
    let table = entries.checked_mul(POOL_ENTRY_BYTES);
    if offset % 4 != 0
        || offset < clear_bytes
        || table.is_none_or(|t| offset > state_bytes || t > state_bytes - offset)
    {
        return Err(format!(
            "the pool table ({entries} entries at +{offset}) must lie in the state after its {clear_bytes} cleared bytes and inside its {state_bytes} bytes"
        ));
    }
    Ok(())
}

/// The default words (`payload.h`): none, or at most `DEFAULT_MAX << 8`, and none for a parameter past `n_params`.
fn defaults_fit(defaults: &[u32; DEFAULTS], n_params: u32) -> std::result::Result<(), String> {
    for (n, d) in defaults.iter().enumerate() {
        if *d != NO_DEFAULT && (n as u32 >= n_params || *d > DEFAULT_MAX << 8 || d % 256 != 0) {
            return Err(format!(
                "the default word {d:#x} of parameter {n} is not a whole value of at most {DEFAULT_MAX} of a declared parameter"
            ));
        }
    }
    Ok(())
}

pub fn valid_code_len(len: usize) -> bool {
    (2..=MAX_CODE_BYTES).contains(&len) && len.is_multiple_of(2)
}

pub fn sections(module: &Module, name: &str, device: &str, object: &Dko) -> Result<Sections> {
    let manifest = &module.manifest;
    let id = &manifest.module.id;
    let dev = crate::devdata::by_short(device)
        .ok_or_else(|| err!("{id}: unknown voice target {device}"))?;
    if dev.identity.capabilities.dsp != "peer" {
        return Err(err!("{id}: {device} does not play a peer voice"));
    }
    let [machine] = manifest.machines.as_slice() else {
        return Err(err!("{id}: a peer voice requires exactly one machine"));
    };
    if !manifest.fxs.is_empty() {
        return Err(err!("{id}: a peer voice module cannot carry effects"));
    }
    let (prefix, _) = machine.dsp_prefix();
    let (code, mut header) = parts(id, object, &prefix)?;
    let device_entries = dev.peer_pool_entries.unwrap_or(0);
    if u64::from(header.pool_entries) > device_entries {
        return Err(err!(
            "{id}: the pool of {} entries does not fit {device}, which gives each voice type {device_entries}",
            header.pool_entries
        ));
    }
    // no protect::check: the protected windows are MAIN's address map; the device data defines none for the peer CPU
    let key = register::machine_key(name, &machine.id);
    header.device = register::device_id(device)?;
    header.machine_key = key;
    let gate = header.contract & sdk::DK_MACHINE_GATE != 0;
    let keys = crate::major3::header_table(manifest, device, vec![key], vec![])?;
    let mut dsp = header.encode();
    dsp.extend_from_slice(&code);
    Ok(Sections {
        keys,
        dsp,
        stereo: false,
        gate,
    })
}

/// The code and the header (without device and machine key) of a voice object.
fn parts(id: &str, object: &Dko, prefix: &str) -> Result<(Vec<u8>, Header)> {
    if object.arch != "cf" || !object.relocs.is_empty() {
        return Err(err!(
            "{id}: a peer voice must be ColdFire code without relocations"
        ));
    }
    let mut nonempty = object.sections.iter().filter(|s| s.size != 0);
    let text = nonempty
        .next()
        .filter(|s| s.kind == "text")
        .ok_or_else(|| err!("{id}: a peer voice starts with one text section"))?;
    let data = nonempty
        .next()
        .filter(|s| s.kind == "data" && nonempty.next().is_none())
        .ok_or_else(|| {
            err!("{id}: a peer voice has one text section and one data section, its {prefix}_desc, and no bss")
        })?;
    let symbol = |name: &str, section: &str| {
        object
            .symbols
            .iter()
            .find(|s| s.name == name && s.global && s.section.as_deref() == Some(section))
            .map(|s| s.value as usize)
            .ok_or_else(|| err!("{id}: a peer voice needs the global symbol {name} in {section}"))
    };
    let note_on = symbol(&format!("{prefix}_note_on"), &text.name)?;
    let render = symbol(&format!("{prefix}_render"), &text.name)?;
    let desc_at = symbol(&format!("{prefix}_desc"), &data.name)?;
    let bytes = unhex(&text.hex)?;
    if !valid_code_len(bytes.len()) || bytes.len() != text.size as usize {
        return Err(err!(
            "{id}: peer voice code must fit {MAX_CODE_BYTES} bytes and be word-aligned"
        ));
    }
    let starts = code_check::check_code(id, &bytes)?;
    for (what, entry) in [("note_on", note_on), ("render", render)] {
        if !entry.is_multiple_of(2) || !starts.get(entry / 2).copied().unwrap_or(false) {
            return Err(err!(
                "{id}: peer voice {what} is not at the start of an instruction"
            ));
        }
    }
    let desc_bytes = unhex(&data.hex)?;
    // The optional `<prefix>_pool`: a `dk_voice_pool`, two words next to the descriptor.
    let pool = match object
        .symbols
        .iter()
        .find(|s| s.name == format!("{prefix}_pool") && s.global)
    {
        None => [0, 0],
        Some(sym) if sym.section.as_deref() == Some(&data.name) => {
            let at = sym.value as usize;
            let words: Vec<u32> = desc_bytes
                .get(at..at + 8)
                .ok_or_else(|| err!("{id}: {prefix}_pool is shorter than a dk_voice_pool"))?
                .chunks_exact(4)
                .map(|b| u32::from_be_bytes(b.try_into().unwrap()))
                .collect();
            [words[0], words[1]]
        }
        Some(_) => {
            return Err(err!(
                "{id}: {prefix}_pool must be in the data section of {prefix}_desc"
            ));
        }
    };
    // The optional `<prefix>_defaults`: a `dk_voice_defaults`, eight signed words (-1: none) next to the descriptor.
    let defaults = match object
        .symbols
        .iter()
        .find(|s| s.name == format!("{prefix}_defaults") && s.global)
    {
        None => [NO_DEFAULT; DEFAULTS],
        Some(sym) if sym.section.as_deref() == Some(&data.name) => {
            let at = sym.value as usize;
            let bytes = desc_bytes.get(at..at + 4 * DEFAULTS).ok_or_else(|| {
                err!("{id}: {prefix}_defaults is shorter than a dk_voice_defaults")
            })?;
            let mut d = [NO_DEFAULT; DEFAULTS];
            for (slot, b) in d.iter_mut().zip(bytes.chunks_exact(4)) {
                let value = i32::from_be_bytes(b.try_into().unwrap());
                *slot = match u32::try_from(value) {
                    Ok(v) if v <= DEFAULT_MAX => v << 8,
                    _ if value == -1 => NO_DEFAULT,
                    _ => {
                        return Err(err!(
                            "{id}: {prefix}_defaults has {value}: a default is 0 to {DEFAULT_MAX}, or -1 for none"
                        ));
                    }
                };
            }
            d
        }
        Some(_) => {
            return Err(err!(
                "{id}: {prefix}_defaults must be in the data section of {prefix}_desc"
            ));
        }
    };
    let desc: Vec<u32> = desc_bytes
        .get(desc_at..desc_at + 4 * sdk::DK_DESC_WORDS as usize)
        .ok_or_else(|| err!("{id}: {prefix}_desc is shorter than a machine descriptor"))?
        .chunks_exact(4)
        .map(|b| u32::from_be_bytes(b.try_into().unwrap()))
        .collect();
    let [
        magic,
        contract,
        n_params,
        voices,
        state_bytes,
        state_clear_bytes,
        _depth,
        _stack,
    ] = desc[..]
    else {
        unreachable!("a descriptor has {} words", sdk::DK_DESC_WORDS)
    };
    if magic != sdk::DK_MAGIC {
        return Err(err!("{id}: {prefix}_desc does not start with DK_MAGIC"));
    }
    if contract & !(sdk::DK_MACHINE_GATE) != sdk::DK_MACHINE_V1 {
        return Err(err!(
            "{id}: peer voice contract {contract:#x}: this host plays a mono machine of contract {} (optionally with {:#x}, gate)",
            sdk::DK_MACHINE_V1,
            sdk::DK_MACHINE_GATE
        ));
    }
    if n_params > sdk::DK_MAX_PARAMS
        || !(1..=8).contains(&voices)
        || state_bytes % 4 != 0
        || state_clear_bytes > state_bytes
    {
        return Err(err!(
            "{id}: {prefix}_desc has parameters, voices or state sizes this host cannot play"
        ));
    }
    pool_fits(pool[0], pool[1], state_bytes, state_clear_bytes)
        .map_err(|why| err!("{id}: {prefix}_pool: {why}"))?;
    defaults_fit(&defaults, n_params).map_err(|why| err!("{id}: {prefix}_defaults: {why}"))?;
    Ok((
        bytes.clone(),
        Header {
            device: 0,
            machine_key: 0,
            note_on: note_on as u32,
            render: render as u32,
            contract,
            n_params,
            voices,
            state_bytes,
            state_clear_bytes,
            code_bytes: bytes.len() as u32,
            pool_offset: pool[0],
            pool_entries: pool[1],
            defaults,
        },
    ))
}

mod code_check;

#[cfg(test)]
mod tests;
