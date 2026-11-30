use core::ffi::c_void;

/// `DK_SS_MAGIC`: 'DKSS'.
pub const MAGIC: u32 = 0x444b_5353;
/// The major version this crate speaks. A host of another major is refused.
pub const MAJOR: u16 = 1;
/// The newest minor this crate knows. A host with a lower minor is refused.
pub const MINOR: u16 = 0;
/// `DK_SS_STEREO`: the host keeps stereo PCM; without it a write folds stereo to mono.
pub const FLAG_STEREO: u16 = 1;

pub(super) type ReserveFn =
    unsafe extern "C" fn(*mut c_void, u32, u32, u32, u32, u32, *mut u32) -> i32;
pub(super) type WriteFn =
    unsafe extern "C" fn(*mut c_void, u32, u32, u32, u32, *const i16, u32) -> i32;
pub(super) type PublishFn = unsafe extern "C" fn(*mut c_void, u32, u32, u32) -> i32;
pub(super) type ClearFn = unsafe extern "C" fn(*mut c_void, u32, u32) -> i32;

/// `dk_sample_store_v1`, as the host wrote it.
#[derive(Clone, Copy)]
#[repr(C)]
pub(super) struct Table {
    pub(super) magic: u32,
    pub(super) major: u16,
    pub(super) minor: u16,
    pub(super) size: u32,
    pub(super) entries: u16,
    pub(super) flags: u16,
    pub(super) heap_bytes: u32,
    pub(super) chunk_frames: u32,
    pub(super) ctx: *mut c_void,
    pub(super) reserve: Option<ReserveFn>,
    pub(super) write: Option<WriteFn>,
    pub(super) publish: Option<PublishFn>,
    pub(super) clear: Option<ClearFn>,
}
