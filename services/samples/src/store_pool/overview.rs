//! The bounded min/max overviews of the frames written to the SampleStore, one for each pool entry of each client (as the standard backing keeps one for each entry, so
//! `dk_sample_pool_peaks` answers for every READY entry, not only the last one loaded). Both channels of a stereo frame count, as on the SHARC backing; the extrema include zero.
//!
//! Memory: `BINS` pairs of 16 bit (2 kB) for each of `STORE_CLIENTS * ENTRIES` entries, in the owner like the track core; all-zero bytes are the empty set (`init`).

use super::STORE_CLIENTS;
use crate::tracks::ENTRIES;
use core::mem::MaybeUninit;

const BINS: usize = 512;

pub(super) struct Overview {
    token: u32,
    frames: u32,
    width: u32,
    bins: [[i16; 2]; BINS],
}

impl Overview {
    pub(super) const fn new() -> Self {
        Self {
            token: 0,
            frames: 0,
            width: 1,
            bins: [[0; 2]; BINS],
        }
    }

    pub(super) fn begin(&mut self, token: u32, frames: u32) {
        self.token = token;
        self.frames = frames;
        self.width = frames.div_ceil(BINS as u32).max(1);
        self.bins.fill([0; 2]);
    }

    /// `pcm` is the interleaved PCM16 of `channels` channels from frame `first`.
    pub(super) fn feed(&mut self, first: u32, pcm: &[i16], channels: usize) {
        let mut col = first / self.width;
        let mut left = self.width - first % self.width;
        for frame in pcm.chunks_exact(channels) {
            let pair = &mut self.bins[col as usize];
            for &value in frame {
                pair[0] = pair[0].min(value);
                pair[1] = pair[1].max(value);
            }
            left -= 1;
            if left == 0 {
                col += 1;
                left = self.width;
            }
        }
    }

    pub(super) fn bins(&self, token: u32) -> Option<&[[i16; 2]]> {
        if token == 0 || token != self.token || self.frames == 0 {
            return None;
        }
        Some(&self.bins[..self.frames.div_ceil(self.width) as usize])
    }
}

/// The overviews of every entry of every client of a store backing.
pub(crate) struct Overviews {
    entry: [Overview; STORE_CLIENTS * ENTRIES],
}

impl Overviews {
    /// The empty set, by value (host tests; the service uses `init`).
    pub(crate) const fn new() -> Self {
        Self {
            entry: [const { Overview::new() }; STORE_CLIENTS * ENTRIES],
        }
    }

    /// Empty the set in place (`slot` is not written through the stack: it is 100 kB or more).
    pub(crate) fn init(slot: &mut MaybeUninit<Self>) {
        // SAFETY: all-zero bytes are the empty set: integers only, and an overview with token 0 answers nothing
        unsafe { slot.as_mut_ptr().write_bytes(0, 1) };
    }

    /// Entry `k` of client `c`, to be loaded.
    pub(super) fn entry(&mut self, c: usize, k: usize) -> &mut Overview {
        &mut self.entry[c * ENTRIES + k]
    }

    /// The overview of entry `k` of client `c` for `token`, if it holds one.
    pub(crate) fn bins(&self, c: usize, k: usize, token: u32) -> Option<&[[i16; 2]]> {
        self.entry.get(c * ENTRIES + k)?.bins(token)
    }
}

#[cfg(test)]
mod tests;
