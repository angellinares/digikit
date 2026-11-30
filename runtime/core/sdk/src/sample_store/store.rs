use super::table::{
    ClearFn, PublishFn, ReserveFn, Table, WriteFn, FLAG_STEREO, MAGIC, MAJOR, MINOR,
};
use crate::voice_host::Step;
use crate::{E_CONTRACT, E_FORMAT, E_MISSING};
use core::ffi::c_void;

/// A checked SampleStore v1 table. All calls run in the UI task and do not block.
#[derive(Clone, Copy)]
pub struct SampleStore {
    entries: u16,
    flags: u16,
    heap_bytes: u32,
    chunk_frames: u32,
    ctx: *mut c_void,
    reserve: ReserveFn,
    write: WriteFn,
    publish: PublishFn,
    clear: ClearFn,
}

impl SampleStore {
    /// Checks the table the image info table gave for `sample_store`.
    ///
    /// Errors: `E_MISSING` for a null pointer, `E_FORMAT` for a bad magic, a size that does not cover the
    /// fields, a null function pointer or no entries, heap or chunk, `E_CONTRACT` for another major or a minor below the one this crate knows.
    ///
    /// # Safety
    /// A non-null `table` must point to at least three readable words (magic, major and minor, size) and, when its
    /// size field says so, to that many bytes, valid for as long as the result is used.
    pub unsafe fn from_info(table: *const u8) -> Result<Self, i32> {
        if table.is_null() {
            return Err(E_MISSING);
        }
        // Only the three header words are read before the size is checked.
        let head = table.cast::<u32>();
        if head.read() != MAGIC {
            return Err(E_FORMAT);
        }
        let (major, minor) = (
            table.add(4).cast::<u16>().read(),
            table.add(6).cast::<u16>().read(),
        );
        if major != MAJOR || minor < MINOR {
            return Err(E_CONTRACT);
        }
        if (head.add(2).read() as usize) < core::mem::size_of::<Table>() {
            return Err(E_FORMAT);
        }
        let t = table.cast::<Table>().read();
        if t.entries == 0 || t.heap_bytes == 0 || t.chunk_frames == 0 {
            return Err(E_FORMAT);
        }
        match (t.reserve, t.write, t.publish, t.clear) {
            (Some(reserve), Some(write), Some(publish), Some(clear)) => Ok(Self {
                entries: t.entries,
                flags: t.flags,
                heap_bytes: t.heap_bytes,
                chunk_frames: t.chunk_frames,
                ctx: t.ctx,
                reserve,
                write,
                publish,
                clear,
            }),
            _ => Err(E_FORMAT),
        }
    }

    /// Pool entries of each voice type.
    pub fn entries(&self) -> u16 {
        self.entries
    }
    /// The PCM heap shared by all voice types.
    pub fn heap_bytes(&self) -> u32 {
        self.heap_bytes
    }
    /// The most frames of one [`SampleStore::write`].
    pub fn chunk_frames(&self) -> u32 {
        self.chunk_frames
    }
    /// The host keeps stereo; without it a write folds stereo to mono.
    pub fn stereo(&self) -> bool {
        self.flags & FLAG_STEREO != 0
    }

    /// Claims heap space for the sample (`owner`, `index`) and gives its token. `Loading`: call again with the same arguments (the host may be
    /// releasing the entry it replaces). `E_NOMEM` when the heap has no room.
    pub fn reserve(
        &self,
        owner: u32,
        index: u32,
        frames: u32,
        rate: u32,
        channels: u32,
    ) -> Result<Step<u32>, i32> {
        let mut token = 0;
        // SAFETY: the pointers were checked non-null at `from_info`; `token` is live for the call.
        let status =
            unsafe { (self.reserve)(self.ctx, owner, index, frames, rate, channels, &mut token) };
        Step::from_status(status, || token)
    }

    /// Copies `pcm` (`channels` int16 values for each frame, interleaved; at most `chunk_frames` frames) to `frame_offset` of the reserved sample.
    /// `Loading`: call again with the same arguments. `E_FORMAT` when `pcm` is not a whole number of frames or has more than `chunk_frames`.
    pub fn write(
        &self,
        owner: u32,
        index: u32,
        token: u32,
        frame_offset: u32,
        pcm: &[i16],
        channels: u32,
    ) -> Result<Step<()>, i32> {
        if channels == 0 || pcm.is_empty() || pcm.len() % channels as usize != 0 {
            return Err(E_FORMAT);
        }
        let frames = (pcm.len() / channels as usize) as u32;
        if frames > self.chunk_frames {
            return Err(E_FORMAT);
        }
        // SAFETY: as in `reserve`; `pcm` holds `frames * channels` values and the host copies them before it returns.
        let status = unsafe {
            (self.write)(
                self.ctx,
                owner,
                index,
                token,
                frame_offset,
                pcm.as_ptr(),
                frames,
            )
        };
        Step::from_status(status, || ())
    }

    /// Makes the written sample visible to the voices of the type, from the next block. `Loading` until the host confirms.
    pub fn publish(&self, owner: u32, index: u32, token: u32) -> Result<Step<()>, i32> {
        // SAFETY: as in `reserve`.
        let status = unsafe { (self.publish)(self.ctx, owner, index, token) };
        Step::from_status(status, || ())
    }

    /// Empties the entry and gives its space back: it is hidden at once and the space is released at the end of the frame, whatever voices play. `Loading` only until the host answered.
    pub fn clear(&self, owner: u32, index: u32) -> Result<Step<()>, i32> {
        // SAFETY: as in `reserve`.
        let status = unsafe { (self.clear)(self.ctx, owner, index) };
        Step::from_status(status, || ())
    }
}
