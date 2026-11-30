//! One load of a card file into a SampleStore entry: the calls the store takes in order (`clear` of what the entry holds, `reserve`, `write` in chunks, `publish`), one call for each
//! `step`. A call that answers LOADING is repeated by the next step with the same arguments, so the chunk being written stays staged until the store has taken it.

use super::overview::Overview;
use core::ffi::CStr;
use dkrt_abi::store_reader::{Lease, Sector, StoreReader};
use dkrt_sdk::sample::{native_header, HEADER_BYTES, RATE};
use dkrt_sdk::sample_store::SampleStore;
use dkrt_sdk::sample_tracks::Info;
use dkrt_sdk::voice_host::Step;
use dkrt_sdk::{E_FORMAT, E_NOT_FOUND};

/// Most frames of one staged chunk (stereo needs twice the samples).
const STAGE_FRAMES: usize = 256;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Phase {
    Clear,
    Reserve,
    Write,
    Publish,
}

pub(super) struct Load {
    file: Lease,
    owner: u32,
    index: u32,
    frames: u32,
    channels: u32,
    chunk_frames: u32,
    /// What the entry will report: the host keeps stereo only with `DK_SS_STEREO`.
    kept_channels: u32,
    phase: Phase,
    token: u32,
    cursor: u32,
    sector: u32,
    /// Frames of the chunk in `pcm` that the store has not taken yet (0: none staged).
    staged: u32,
    pcm: [i16; 2 * STAGE_FRAMES],
}

impl Load {
    /// Open `path` and check its header. `replace`: the entry may hold a sample, which the load clears first, so its space is free for the new one.
    pub(super) fn start(
        reader: &StoreReader,
        store: &SampleStore,
        path: &CStr,
        buffer: &mut Sector,
        owner: u32,
        index: u32,
        replace: bool,
    ) -> Result<Self, i32> {
        let file = reader.lease(path)?;
        file.read(0, buffer)?;
        let (frames, channels) = native_header(buffer.bytes(), file.size())?;
        if channels != 1 && channels != 2 {
            return Err(E_FORMAT);
        }
        Ok(Self {
            file,
            owner,
            index,
            frames,
            channels,
            chunk_frames: store.chunk_frames().min(STAGE_FRAMES as u32),
            kept_channels: if store.stereo() { channels } else { 1 },
            phase: if replace {
                Phase::Clear
            } else {
                Phase::Reserve
            },
            token: 0,
            cursor: 0,
            sector: 0,
            staged: 0,
            pcm: [0; 2 * STAGE_FRAMES],
        })
    }

    pub(super) fn token(&self) -> u32 {
        self.token
    }

    /// Make one call of the store. A host that does not know the owner yet answers `E_NOT_FOUND` to the first call (`clear`, `reserve`): the module's voice install has not reached
    /// the host (at boot a module may ask for its saved samples before that). That is "not yet", not a failure: the same call is made again on a later step, one call a step, until the
    /// host knows the owner or the load is dropped (the client closes or a newer request replaces it, `StorePool::release` and `supersede`). Past `reserve` the host has had the
    /// owner, so `E_NOT_FOUND` is an error then.
    ///
    /// `Ok(None)`: not finished, step again. `Ok(Some(info))`: the sample is published. `Err`: the load failed (the entry may still hold space; the next
    /// load of it clears first).
    pub(super) fn step(
        &mut self,
        store: &SampleStore,
        buffer: &mut Sector,
        overview: &mut Overview,
    ) -> Result<Option<Info>, i32> {
        match self.step_call(store, buffer, overview) {
            Err(E_NOT_FOUND) if matches!(self.phase, Phase::Clear | Phase::Reserve) => Ok(None),
            result => result,
        }
    }

    fn step_call(
        &mut self,
        store: &SampleStore,
        buffer: &mut Sector,
        overview: &mut Overview,
    ) -> Result<Option<Info>, i32> {
        match self.phase {
            Phase::Clear => {
                if let Step::Done(()) = store.clear(self.owner, self.index)? {
                    self.phase = Phase::Reserve;
                }
            }
            Phase::Reserve => {
                let step =
                    store.reserve(self.owner, self.index, self.frames, RATE, self.channels)?;
                if let Step::Done(token) = step {
                    self.token = token;
                    overview.begin(self.index, token, self.frames);
                    self.phase = Phase::Write;
                }
            }
            Phase::Write => self.write(store, buffer, overview)?,
            Phase::Publish => {
                if let Step::Done(()) = store.publish(self.owner, self.index, self.token)? {
                    overview.finish();
                    return Ok(Some(Info {
                        frames: self.frames,
                        rate: RATE,
                        channels: self.kept_channels,
                        token: self.token,
                    }));
                }
            }
        }
        Ok(None)
    }

    fn write(
        &mut self,
        store: &SampleStore,
        buffer: &mut Sector,
        overview: &mut Overview,
    ) -> Result<(), i32> {
        if self.staged == 0 {
            self.stage(buffer)?;
        }
        let samples = (self.staged * self.channels) as usize;
        let chunk = &self.pcm[..samples];
        let step = store.write(
            self.owner,
            self.index,
            self.token,
            self.cursor,
            chunk,
            self.channels,
        )?;
        if let Step::Done(()) = step {
            overview.feed(self.cursor, chunk, self.channels as usize);
            self.cursor += self.staged;
            self.staged = 0;
            if self.cursor == self.frames {
                self.phase = Phase::Publish;
            }
        }
        Ok(())
    }

    /// Read the next chunk from the card into `pcm`: at most `chunk_frames`, and not past the end of the sector it starts in (a frame never straddles two).
    fn stage(&mut self, buffer: &mut Sector) -> Result<(), i32> {
        let stride = 2 * self.channels as usize;
        let position = HEADER_BYTES + stride * self.cursor as usize;
        let sector_bytes = buffer.bytes().len();
        let sector = (position / sector_bytes) as u32;
        let offset = position % sector_bytes;
        if sector != self.sector {
            self.file.read(sector, buffer)?;
            self.sector = sector;
        }
        let frames = ((self.frames - self.cursor) as usize)
            .min(self.chunk_frames as usize)
            .min((sector_bytes - offset) / stride);
        let data = &buffer.bytes()[offset..offset + frames * stride];
        let (pairs, _) = data.as_chunks::<2>();
        for (value, bytes) in self.pcm.iter_mut().zip(pairs) {
            *value = i16::from_be_bytes(*bytes);
        }
        self.staged = frames as u32;
        Ok(())
    }
}
