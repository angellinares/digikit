//! Pack the code of one peer machine into the device-bound processor section.

use crate::{dko::Dko, error::*, major3::Sections, module::Module, register};
use dkneeds::peer_renderer as wire;

pub const PLACE: &str = "peer.renderer";
const ENTRY: &str = "dk_pcm_render";

pub fn sections(module: &Module, name: &str, device: &str, object: &Dko) -> Result<Sections> {
    let manifest = &module.manifest;
    let id = &manifest.module.id;
    let dev = crate::devdata::by_short(device)
        .ok_or_else(|| err!("{id}: unknown renderer target {device}"))?;
    if dev.identity.capabilities.dsp != "peer" {
        return Err(err!(
            "{id}: {device} does not support a peer audio renderer"
        ));
    }
    let [machine] = manifest.machines.as_slice() else {
        return Err(err!("{id}: a peer renderer requires exactly one machine"));
    };
    if !manifest.fxs.is_empty() {
        return Err(err!("{id}: a peer machine cannot carry effects"));
    }
    let code = code(id, object)?;
    if manifest.module.category != "core" {
        crate::protect::check(id, object, &crate::protect::windows_of([dev]))?;
    }
    let key = register::machine_key(name, &machine.id);
    let keys = crate::major3::header_table(manifest, device, vec![key], vec![])?;
    let mut dsp = wire::Header::encode(register::device_id(device)? as u32, key).to_vec();
    dsp.extend_from_slice(&code);
    Ok(Sections {
        keys,
        dsp,
        stereo: false,
        gate: false,
    })
}

fn code(id: &str, object: &Dko) -> Result<Vec<u8>> {
    if object.arch != "cf" || !object.relocs.is_empty() {
        return Err(err!(
            "{id}: peer renderer must be ColdFire code without relocations"
        ));
    }
    let mut nonempty = object.sections.iter().filter(|s| s.size != 0);
    let section = nonempty
        .next()
        .filter(|s| s.kind == "text" && nonempty.next().is_none())
        .ok_or_else(|| err!("{id}: peer renderer needs one text section and no data or BSS"))?;
    let defined = object.symbols.iter().any(|s| {
        s.name == ENTRY && s.global && s.value == 0 && s.section.as_ref() == Some(&section.name)
    });
    if !defined {
        return Err(err!(
            "{id}: peer renderer entry {ENTRY} must be at the start of its text"
        ));
    }
    let bytes = unhex(&section.hex)?;
    if !wire::valid_code_len(bytes.len()) || bytes.len() != section.size as usize {
        return Err(err!(
            "{id}: peer renderer code must fit {} bytes and be word-aligned",
            wire::MAX_CODE_BYTES
        ));
    }
    check_code(id, &bytes)?;
    Ok(bytes)
}

/// Check the static instruction layout and control transfers of the payload and return where
/// instructions start, one flag per word. The calling convention still relies on the renderer
/// honoring its ABI.
pub(crate) fn check_code(id: &str, bytes: &[u8]) -> Result<Vec<bool>> {
    use coldfire::decode::Form;
    use coldfire::{Ea, Operand};

    let mut starts = vec![false; bytes.len() / 2];
    let mut transfers = Vec::new();
    let mut offset = 0;
    while offset < bytes.len() {
        starts[offset / 2] = true;
        let insn = coldfire::decode_at(bytes, 0, offset)
            .filter(|i| {
                !i.privileged()
                    && i.form != Form::Trap
                    && matches!(i.unit(), "isa_a" | "isa_b" | "isa_c" | "emac")
            })
            .ok_or_else(|| err!("{id}: unsupported peer renderer instruction at +{offset:#x}"))?;
        let end = offset + insn.len as usize;
        if end > bytes.len() {
            return Err(err!(
                "{id}: truncated peer renderer instruction at +{offset:#x}"
            ));
        }
        let jump_or_call = matches!(insn.form, Form::Jmp | Form::Jsr);
        let operands = insn.operands();
        if jump_or_call && !matches!(operands.first(), Some(Operand::Ea(Ea::PcDisp { .. }))) {
            return Err(err!(
                "{id}: non-local peer renderer jump or call at +{offset:#x}"
            ));
        }
        let inside = |target: u32| (target as usize) < bytes.len() && target.is_multiple_of(2);
        for operand in &operands {
            match *operand {
                Operand::Ea(Ea::AbsW(_) | Ea::AbsL(_) | Ea::PcIdx { .. }) => {
                    return Err(err!(
                        "{id}: non-local peer renderer operand at +{offset:#x}"
                    ));
                }
                Operand::Ea(Ea::PcDisp { base, d16 }) => {
                    let target = base.wrapping_add_signed(d16 as i32);
                    if !inside(target) {
                        return Err(err!(
                            "{id}: non-local peer renderer operand at +{offset:#x}"
                        ));
                    }
                    if jump_or_call {
                        transfers.push((offset, target));
                    }
                }
                Operand::Target(target) => transfers.push((offset, target)),
                _ => {}
            }
        }
        if end == bytes.len() && !matches!(insn.form, Form::Rts | Form::Bra | Form::Jmp) {
            return Err(err!(
                "{id}: peer renderer falls through the end of its text"
            ));
        }
        offset = end;
    }
    for (offset, target) in transfers {
        if !target.is_multiple_of(2) || !starts.get(target as usize / 2).copied().unwrap_or(false) {
            return Err(err!(
                "{id}: non-local peer renderer instruction target at +{offset:#x}"
            ));
        }
    }
    Ok(starts)
}

#[cfg(test)]
mod tests;
