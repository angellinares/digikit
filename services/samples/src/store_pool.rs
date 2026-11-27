//! `StorePool`: the sample pool of a module on a platform host that keeps sample PCM (SampleStore, `dkrt_sdk::sample_store`). The host owns placement; this owner object owns the
//! policy: which card file goes into which pool index of which module, and when.
//!
//! A module is a client (the slots of the pool table, `table.rs`) named to the store by its owner: the consumer id the runtime numbers it by, the one the machines adapter gave the
//! voice host when it installed the module's voice. Entry `k` of client `c` is entry `k` of the pool the host keeps for that owner. The requests the module's calls leave in the
//! table are served one at a time, because the host has one command in flight: a load (`load.rs`) is `clear`, `reserve`, `write` chunks in order and `publish`, one store call for each
//! tick; a clear is `clear`. A host that does not know the owner yet (`E_NOT_FOUND` to the first call of a load) is "not yet": see `load.rs`. One overview (peaks) is kept for each client, the entry last loaded or asked for; another entry's is recounted from its card file when a view asks (`overview.rs`, `recount.rs`). A replaced entry is cleared first and reserved again, so it gets a new token, and a released module has all its entries cleared before its slot is free.

mod load;
mod overview;
mod recount;

use crate::table::{PoolCell, Req};
use crate::tracks::ENTRIES;
use core::ffi::CStr;
use dkrt_abi::core_api::{CoreApi, LOG_INFO};
use dkrt_abi::store_reader::{Sector, StoreReader};
use dkrt_sdk::dsp_host::{self, DspHost};
use dkrt_sdk::sample_store::SampleStore;
use dkrt_sdk::sample_tracks::{Info, PATH};
use dkrt_sdk::voice_host::Step;
use dkrt_sdk::{
    logk, E_BUSY, E_CHANGED, E_CONTRACT, E_NOMEM, E_NOT_FOUND, E_POOL, E_SEL_PATH, E_TOO_BIG,
};
use load::Load;
pub(crate) use overview::Overviews;
use recount::Recount;

// A job is the one thing in flight and lives in the owner: there is no allocator to box the load.
#[allow(clippy::large_enum_variant)]
/// Client slots of a store backing: one for each voice type the host can install (the device files' `[adapter.peer_audio] voice_types`, most of all peer devices), since a module
/// that has a pool has a voice installed under its owner.
pub(crate) const STORE_CLIENTS: usize = dkrt_abi::profiles::PEER_VOICE_TYPES_MAX;

enum Job {
    Load {
        c: usize,
        k: usize,
        load: Load,
    },
    Clear {
        c: usize,
        k: usize,
    },
    /// The overview of entry `k` is rebuilt from its card file.
    Recount {
        c: usize,
        recount: Recount,
    },
}

pub(crate) struct StorePool {
    store: SampleStore,
    reader: StoreReader,
    /// The owner (consumer id) of each client slot, 0 when free.
    owner: [u8; STORE_CLIENTS],
    /// The entries of each client the host may hold space for (bit `k`): reserved, loading or published.
    held: [u16; STORE_CLIENTS],
    /// The module of the slot is gone: its held entries are being cleared, then the slot is free.
    leaving: [bool; STORE_CLIENTS],
    job: Option<Job>,
    buffer: Sector,
}

const _: () = assert!(ENTRIES <= 16, "`held` has one bit for each entry");

impl StorePool {
    /// The pool over the `samples` part of the image's `dsp_host` table and the file reader, if the image has both.
    pub(crate) fn from_info<C: CoreApi>(core: &C) -> Option<Self> {
        // SAFETY: the contents of the image info table are supplied by Patchkit.
        let store = unsafe { DspHost::from_info(core.info(dsp_host::NAME_HASH).cast()) }
            .ok()?
            .samples()?;
        let reader = unsafe { StoreReader::from_info(core) }?;
        Some(Self::new(store, reader))
    }

    pub(crate) fn new(store: SampleStore, reader: StoreReader) -> Self {
        Self {
            store,
            reader,
            owner: [0; STORE_CLIENTS],
            held: [0; STORE_CLIENTS],
            leaving: [false; STORE_CLIENTS],
            job: None,
            buffer: Sector::zeroed(),
        }
    }

    /// `dk_sample_pool_open`: the handle of the calling module's pool (a slot of the table; the same one on every call of the module).
    pub(crate) fn open<C: CoreApi>(&mut self, core: &C, table: &PoolCell) -> i32 {
        let owner = core.current_source();
        if owner == 0 {
            return E_NOT_FOUND;
        }
        let slot = self
            .owner
            .iter()
            .position(|o| *o == owner)
            .or_else(|| self.owner.iter().position(|o| *o == 0));
        let Some(c) = slot else {
            return E_POOL;
        };
        // A module that comes back before its old entries are cleared keeps its slot: they are replaced like any entry.
        self.owner[c] = owner;
        self.leaving[c] = false;
        let entries = usize::from(self.store.entries());
        table.with(core, |t| t.open_client(c, entries));
        c as i32 + 1
    }

    /// The module with consumer id `owner` is gone: its pool closes and every entry the host holds for it is cleared.
    pub(crate) fn release<C: CoreApi>(&mut self, core: &C, table: &PoolCell, owner: u8) {
        let Some(c) = self.owner.iter().position(|o| *o == owner && owner != 0) else {
            return;
        };
        self.leaving[c] = true;
        table.with(core, |t| t.close_client(c));
        match &self.job {
            Some(Job::Load { c: loading, k, .. }) if *loading == c => {
                self.job = Some(Job::Clear { c, k: *k });
            }
            Some(Job::Recount { c: counting, .. }) if *counting == c => self.job = None,
            _ => {}
        }
    }

    /// `dk_sample_pool_peaks`: the overview of entry `index` of client `c` (the caller has checked that the entry is READY with `token`); `E_CHANGED` when the overview is not the
    /// one of that token.
    ///
    /// # Safety
    /// `out` is null or writable for `capacity` bytes.
    pub(crate) unsafe fn peaks(
        overviews: &Overviews,
        c: usize,
        index: u32,
        token: u32,
        out: *mut u8,
        capacity: u32,
    ) -> i32 {
        let Some(bins) = overviews.bins(c, index as usize, token) else {
            return E_CHANGED;
        };
        let bytes = core::mem::size_of_val(bins);
        if out.is_null() || (capacity as usize) < bytes {
            return E_CONTRACT;
        }
        core::ptr::copy_nonoverlapping(bins.as_ptr().cast::<u8>(), out, bytes);
        bins.len() as i32
    }

    /// One step of the one job in flight, or the start of the next: a clear for a module that left, then the oldest request of a module.
    pub(crate) fn tick<C: CoreApi>(
        &mut self,
        core: &C,
        table: &PoolCell,
        overviews: &mut Overviews,
    ) {
        if self.job.is_some() {
            self.supersede(core, table);
            self.step(core, table, overviews);
            return;
        }
        if self.start_leaving() {
            return;
        }
        let mut path = [0u8; PATH];
        let request = table.with(core, |t| t.take_request(&mut path));
        match request {
            Some((c, k, Req::Select, len)) => self.start_load(core, table, c, k, &path[..=len]),
            Some((c, k, Req::Unbind, _)) if self.owner[c] != 0 && self.held[c] & (1 << k) != 0 => {
                self.job = Some(Job::Clear { c, k });
            }
            Some(_) => {}
            None => self.start_recount(core, table, overviews),
        }
    }

    /// An overview a view asked for that the client's overview is not: counted again from the card file. An entry that is not READY with the asked token has nothing to count.
    fn start_recount<C: CoreApi>(&mut self, core: &C, table: &PoolCell, overviews: &mut Overviews) {
        let Some((c, k, token)) = overviews.take_want() else {
            return;
        };
        if self.owner[c] == 0 || self.leaving[c] {
            return;
        }
        let mut path = [0u8; PATH];
        let Some(len) = table.with(core, |t| t.recount_path(c, k, token, &mut path)) else {
            return;
        };
        let Ok(path) = CStr::from_bytes_with_nul(&path[..=len]) else {
            return;
        };
        if let Ok(recount) = Recount::start(
            &self.reader,
            path,
            &mut self.buffer,
            overviews.client(c),
            k as u32,
            token,
        ) {
            self.job = Some(Job::Recount { c, recount });
        }
    }

    /// A newer request for the entry a load is filling replaces the load: the entry is cleared and the request is taken next.
    fn supersede<C: CoreApi>(&mut self, core: &C, table: &PoolCell) {
        match &self.job {
            Some(Job::Load { c, k, .. }) => {
                let (c, k) = (*c, *k);
                if table.with(core, |t| t.has_request(c, k)) {
                    self.job = Some(Job::Clear { c, k });
                }
            }
            // a recount of a sample that is being replaced is dropped; its want is asked again
            Some(Job::Recount { c, .. }) => {
                let c = *c;
                if table.with(core, |t| (0..ENTRIES).any(|k| t.has_request(c, k))) {
                    self.job = None;
                }
            }
            _ => {}
        }
    }

    fn start_leaving(&mut self) -> bool {
        for c in 0..STORE_CLIENTS {
            if !self.leaving[c] {
                continue;
            }
            if self.held[c] == 0 {
                self.owner[c] = 0;
                self.leaving[c] = false;
                continue;
            }
            let k = self.held[c].trailing_zeros() as usize;
            self.job = Some(Job::Clear { c, k });
            return true;
        }
        false
    }

    /// `path` is the stored path with its NUL at the end.
    fn start_load<C: CoreApi>(
        &mut self,
        core: &C,
        table: &PoolCell,
        c: usize,
        k: usize,
        path: &[u8],
    ) {
        if self.owner[c] == 0 || self.leaving[c] {
            return;
        }
        let bit = 1u16 << k;
        let started = CStr::from_bytes_with_nul(path)
            .map_err(|_| E_SEL_PATH)
            .and_then(|path| {
                Load::start(
                    &self.reader,
                    &self.store,
                    path,
                    &mut self.buffer,
                    u32::from(self.owner[c]),
                    k as u32,
                    self.held[c] & bit != 0,
                )
            });
        match started {
            Ok(load) => {
                self.held[c] |= bit;
                table.with(core, |t| t.loading(c, k));
                self.job = Some(Job::Load { c, k, load });
            }
            Err(E_BUSY) => table.with(core, |t| t.retry(c, k)),
            Err(error) => self.finish(core, table, c, k, Err(error), 0),
        }
    }

    /// One store call of the job in flight.
    fn step<C: CoreApi>(&mut self, core: &C, table: &PoolCell, overviews: &mut Overviews) {
        match self.job.take() {
            Some(Job::Clear { c, k }) => {
                let owner = u32::from(self.owner[c]);
                if let Ok(Step::Loading) = self.store.clear(owner, k as u32) {
                    self.job = Some(Job::Clear { c, k });
                } else {
                    // done, or an owner the host no longer knows: it holds nothing
                    self.held[c] &= !(1 << k);
                }
            }
            Some(Job::Load { c, k, mut load }) => {
                // the load makes the entry the overview of its client: a want for another entry waits for the load
                match load.step(&self.store, &mut self.buffer, overviews.client(c)) {
                    Ok(None) => self.job = Some(Job::Load { c, k, load }),
                    Ok(Some(info)) => self.finish(core, table, c, k, Ok(info), info.token),
                    Err(error) => self.finish(core, table, c, k, Err(error), load.token()),
                }
            }
            Some(Job::Recount { c, mut recount }) => {
                // an error ends the recount: the view asks again and the file is tried again
                if let Ok(false) = recount.step(&mut self.buffer, overviews.client(c)) {
                    self.job = Some(Job::Recount { c, recount });
                }
            }
            None => {}
        }
    }

    /// Tell the module and the log how the load of entry `k` of client `c` ended. A store that has no room is "does not fit the live pool" (`E_TOO_BIG`) to the module.
    fn finish<C: CoreApi>(
        &self,
        core: &C,
        table: &PoolCell,
        c: usize,
        k: usize,
        result: Result<Info, i32>,
        token: u32,
    ) {
        let result = result.map_err(|e| if e == E_NOMEM { E_TOO_BIG } else { e });
        let (code, frames) = match result {
            Ok(info) => (0, info.frames),
            Err(error) => (error, 0),
        };
        // Same event as the SHARC backing; no per-chunk traffic.
        // SAFETY: the log call of the core
        unsafe {
            core.log(
                logk::POOL_LOAD,
                if code == 0 { LOG_INFO } else { logk::F_ERROR },
                [u32::from(self.owner[c]) << 8, code as u32, frames, 0, token],
            )
        }
        table.with(core, |t| t.finish(c, k, result));
    }
}

#[cfg(test)]
mod tests;
