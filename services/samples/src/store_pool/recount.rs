//! One recount of an overview from a card file: the sample of entry `k` is read sector by sector, one sector for each `step`, and counted into the client's overview. It makes no
//! store call: the overview of an entry that is not the one the last load fed is rebuilt from the file the entry was loaded from.

use super::overview::Overview;
use core::ffi::CStr;
use dkrt_abi::store_reader::{Lease, Sector, StoreReader};
use dkrt_sdk::sample::{native_header, HEADER_BYTES};
use dkrt_sdk::E_FORMAT;

/// Most frames counted in one step (the sector gives at most `sector / 2` frames of one channel).
const STEP_FRAMES: usize = 256;

pub(super) struct Recount {
    file: Lease,
    frames: u32,
    channels: u32,
    cursor: u32,
}

impl Recount {
    /// Open `path`, check its header and clear `overview` for entry `index` with `token`.
    pub(super) fn start(
        reader: &StoreReader,
        path: &CStr,
        buffer: &mut Sector,
        overview: &mut Overview,
        index: u32,
        token: u32,
    ) -> Result<Self, i32> {
        let file = reader.lease(path)?;
        file.read(0, buffer)?;
        let (frames, channels) = native_header(buffer.bytes(), file.size())?;
        if channels != 1 && channels != 2 {
            return Err(E_FORMAT);
        }
        overview.begin(index, token, frames);
        Ok(Self {
            file,
            frames,
            channels,
            cursor: 0,
        })
    }

    /// Count the frames of the next sector. `true` when the overview is complete.
    pub(super) fn step(
        &mut self,
        buffer: &mut Sector,
        overview: &mut Overview,
    ) -> Result<bool, i32> {
        let stride = 2 * self.channels as usize;
        let position = HEADER_BYTES + stride * self.cursor as usize;
        let sector_bytes = buffer.bytes().len();
        self.file.read((position / sector_bytes) as u32, buffer)?;
        let offset = position % sector_bytes;
        let frames = ((self.frames - self.cursor) as usize)
            .min(STEP_FRAMES)
            .min((sector_bytes - offset) / stride);
        let data = &buffer.bytes()[offset..offset + frames * stride];
        let mut pcm = [0i16; 2 * STEP_FRAMES];
        let (pairs, _) = data.as_chunks::<2>();
        for (value, bytes) in pcm.iter_mut().zip(pairs) {
            *value = i16::from_be_bytes(*bytes);
        }
        overview.feed(
            self.cursor,
            &pcm[..frames * self.channels as usize],
            self.channels as usize,
        );
        self.cursor += frames as u32;
        if self.cursor == self.frames {
            overview.finish();
            return Ok(true);
        }
        Ok(false)
    }
}
