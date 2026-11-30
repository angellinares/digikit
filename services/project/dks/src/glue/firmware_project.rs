//! What the service reads of the firmware: the `MmcFs` object's slot records and the byte of the current slot.
#[cfg(target_arch = "m68k")]
use core::ptr::{addr_of, read_volatile};
use dkrt_svc_project::engine::ListingLayout;

/// `MmcFs *f(void)` of the firmware (`cf.project.fn.mmcfs`); 0 on a host build and when the port has no such name.
#[cfg(target_arch = "m68k")]
pub(super) unsafe fn firmware_mmcfs() -> u32 {
    if core::hint::black_box(dkfw::project::mmcfs as usize) == 0 {
        0
    } else {
        dkfw::project::mmcfs()
    }
}
#[cfg(not(target_arch = "m68k"))]
pub(super) unsafe fn firmware_mmcfs() -> u32 {
    0
}

/// Where the first slot record sits in the firmware's `MmcFs` object (`cf.project.value.rec_base`: a number the port file gives per firmware, 0x10 or 0xc; the record itself is
/// `ListingLayout` of the engine). The extern is declared here (the value is `codegen = false`) and `[object.externs]` of `dks/module.toml` names it: `patchkit pack` makes it
/// the import `dk_fw_<hash>`, which the loader resolves from the port file. `None` on a host build and when the port has no such name (address 0).
#[cfg(target_arch = "m68k")]
pub(super) fn firmware_listing() -> Option<ListingLayout> {
    extern "C" {
        static project_rec_base: u8;
    }
    // SAFETY: only the address is used, as the number the port file resolves it to; 0 when the port marks it absent.
    let base = core::hint::black_box(unsafe { addr_of!(project_rec_base) } as usize);
    (base != 0).then(|| ListingLayout::new(base))
}
#[cfg(not(target_arch = "m68k"))]
pub(super) fn firmware_listing() -> Option<ListingLayout> {
    None
}

/// The slot of the current project as the firmware stores it (`cf.project.value.slot_byte`: one byte, -1 for none); `None` on a host build and for no project. The byte holds the
/// last persisted slot, read before the stock project load (ports/fw/project.toml). The extern is declared here and not in `dkfw` (the value is `codegen = false`), and
/// `[object.externs]` of `dks/module.toml` names it, as it names the hook tails: `patchkit pack` makes it the import `dk_fw_<hash>`, which the loader resolves from the
/// port file. The address is 0 only when the port marks the name absent for the firmware (the loader accepts the file and the read is off).
#[cfg(target_arch = "m68k")]
pub(super) fn firmware_slot() -> Option<u32> {
    extern "C" {
        static project_slot_byte: u8;
    }
    // SAFETY: the address is the firmware's variable, resolved by the port file; 0 when the port marks it absent.
    unsafe {
        let at = core::hint::black_box(addr_of!(project_slot_byte) as usize);
        if at == 0 {
            return None;
        }
        let slot = read_volatile(at as *const u8) as i8;
        if slot >= 0 {
            Some(slot as u32)
        } else {
            None
        }
    }
}
#[cfg(not(target_arch = "m68k"))]
pub(super) fn firmware_slot() -> Option<u32> {
    None
}
