//! The bounded min/max overview of the frames written to the SampleStore, one for each client (the entry the module last asked peaks for, not one for each entry: that
//! would hold `STORE_CLIENTS * ENTRIES` overviews). A load of an entry makes it the client's overview, as it feeds it on the way. `dk_sample_pool_peaks` for another entry
//! finds the overview of a different entry, leaves a want for it and answers "not ready" (`E_CHANGED`); the next tick with no job in flight recounts it from the card file
//! (`recount.rs`) and the view asks again. Both channels of a stereo frame count, as on the SHARC backing; the extrema include zero.
//!
//! Memory: `BINS` pairs of 16 bit (2 kB) for each of `STORE_CLIENTS` clients, in the owner like the track core; all-zero bytes are the empty set (`init`).

use super::STORE_CLIENTS;
use core::cell::Cell;
use core::mem::MaybeUninit;

pub(super) const BINS: usize = 512;

pub(super) struct Overview {
    /// The entry the bins describe.
    index: u32,
    token: u32,
    frames: u32,
    width: u32,
    /// Every frame of the entry has been counted: only then does the overview answer.
    complete: bool,
    bins: [[i16; 2]; BINS],
}

impl Overview {
    pub(super) const fn new() -> Self {
        Self {
            index: 0,
            token: 0,
            frames: 0,
            width: 1,
            complete: false,
            bins: [[0; 2]; BINS],
        }
    }

    /// Start counting the `frames` of entry `index` with `token`: the old overview is gone.
    pub(super) fn begin(&mut self, index: u32, token: u32, frames: u32) {
        self.index = index;
        self.token = token;
        self.frames = frames;
        self.width = frames.div_ceil(BINS as u32).max(1);
        self.complete = false;
        self.bins.fill([0; 2]);
    }

    /// All frames are counted.
    pub(super) fn finish(&mut self) {
        self.complete = true;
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

    fn bins(&self, index: u32, token: u32) -> Option<&[[i16; 2]]> {
        if token == 0
            || token != self.token
            || index != self.index
            || !self.complete
            || self.frames == 0
        {
            return None;
        }
        Some(&self.bins[..self.frames.div_ceil(self.width) as usize])
    }
}

/// The overview of every client of a store backing, and what a view has asked for that none holds.
pub(crate) struct Overviews {
    client: [Overview; STORE_CLIENTS],
    /// Per client: the entry plus one a view asked for (0: nothing), and its token.
    want_entry: [Cell<u8>; STORE_CLIENTS],
    want_token: [Cell<u32>; STORE_CLIENTS],
}

impl Overviews {
    /// The empty set, by value (host tests; the service uses `init`).
    pub(crate) const fn new() -> Self {
        Self {
            client: [const { Overview::new() }; STORE_CLIENTS],
            want_entry: [const { Cell::new(0) }; STORE_CLIENTS],
            want_token: [const { Cell::new(0) }; STORE_CLIENTS],
        }
    }

    /// Empty the set in place (`slot` is not written through the stack).
    pub(crate) fn init(slot: &mut MaybeUninit<Self>) {
        // SAFETY: all-zero bytes are the empty set: integers and cells of integers only, and an overview that is not complete answers nothing
        unsafe { slot.as_mut_ptr().write_bytes(0, 1) };
    }

    /// The overview of client `c`, to be loaded or recounted.
    pub(super) fn client(&mut self, c: usize) -> &mut Overview {
        &mut self.client[c]
    }

    /// The overview of entry `k` of client `c` for `token`, if the client's overview is that one and complete. Otherwise the want is noted for the next tick.
    pub(crate) fn bins(&self, c: usize, k: usize, token: u32) -> Option<&[[i16; 2]]> {
        let found = self.client.get(c)?.bins(k as u32, token);
        if found.is_none() {
            self.want_entry[c].set(k as u8 + 1);
            self.want_token[c].set(token);
        }
        found
    }

    /// The oldest want, taken: `(client, entry, token)`. A want that the overview already satisfies (a load or a recount finished meanwhile) is dropped.
    pub(super) fn take_want(&self) -> Option<(usize, usize, u32)> {
        for c in 0..STORE_CLIENTS {
            let entry = self.want_entry[c].replace(0);
            if entry == 0 {
                continue;
            }
            let (k, token) = (usize::from(entry) - 1, self.want_token[c].get());
            if self.client[c].bins(k as u32, token).is_none() {
                return Some((c, k, token));
            }
        }
        None
    }
}

#[cfg(test)]
mod tests;
