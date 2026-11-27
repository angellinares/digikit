use core::ffi::c_void;

/// `DK_DH_MAGIC`: 'DKDH'.
pub const MAGIC: u32 = 0x444b_4448;
/// The major version this crate speaks. A host of another major is refused.
pub const MAJOR: u16 = 1;
/// The newest minor this crate knows. A host with a lower minor is refused.
pub const MINOR: u16 = 0;
/// `DK_DH_KIND_SHARC`.
pub const KIND_SHARC: u32 = 1;
/// `DK_DH_KIND_PEER`.
pub const KIND_PEER: u32 = 2;

/// `dk_dsp_host_v1`, as the host wrote it. The parts stay raw pointers until their own readers check them.
#[derive(Clone, Copy)]
#[repr(C)]
pub(super) struct Table {
    pub(super) magic: u32,
    pub(super) major: u16,
    pub(super) minor: u16,
    pub(super) size: u32,
    pub(super) kind: u32,
    pub(super) voices: *const c_void,
    pub(super) samples: *const c_void,
    pub(super) effects: *const c_void,
}
