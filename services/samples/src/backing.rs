//! `Backing`: what holds the PCM of the module pools, chosen once at `start`.
//! - `Card`: the standard backing, the SHARC service's: the tracks (`tracks.rs`) over the sample-pool adapter (`pool.rs`), which `Samples` owns beside it.
//! - `Store`: a platform host's SampleStore (`store_pool.rs`), which keeps the PCM itself.
//!
//! `Samples` calls one method for each moment the backings differ in, and holds no test of which backing it has.

use crate::peakwin::PeakWindows;
use crate::pool::Pool;
use crate::store_pool::{Overviews, StorePool};
use crate::table::PoolCell;
use crate::tracks::Tracks;
use dkrt_abi::core_api::CoreApi;
use dkrt_abi::dsp_kind::DspKind;
use dkrt_abi::service::tick_phase;

// One backing lives in the owner for the life of the service; there is no allocator to box the store.
#[allow(clippy::large_enum_variant)]
pub(crate) enum Backing {
    Card,
    Store(StorePool),
}

impl Backing {
    /// The SampleStore of the image when the device plays on a peer core and the image has the store and the file reader; else the standard backing.
    pub(crate) fn choose<C: CoreApi>(core: &C) -> Backing {
        if DspKind::of(core.device_id()) == DspKind::Peer {
            if let Some(pool) = StorePool::from_info(core) {
                return Backing::Store(pool);
            }
        }
        Backing::Card
    }

    /// Does the backing keep the PCM itself (so no adapter has to be there)?
    pub(crate) fn is_store(&self) -> bool {
        matches!(self, Backing::Store(_))
    }

    /// `dk_sample_pool_open`.
    pub(crate) fn open_first<C: CoreApi>(
        &mut self,
        core: &C,
        table: &PoolCell,
        tracks: &Tracks,
    ) -> i32 {
        match self {
            Backing::Card => tracks.open_first(core),
            Backing::Store(pool) => pool.open(core, table),
        }
    }

    /// `dk_sample_pool_peaks`.
    ///
    /// # Safety
    /// `out` is null or writable for `capacity` bytes.
    #[allow(clippy::too_many_arguments)]
    pub(crate) unsafe fn peaks<C: CoreApi>(
        &self,
        core: &C,
        table: &PoolCell,
        tracks: &Tracks,
        pool: &Pool,
        overviews: &Overviews,
        handle: u32,
        index: u32,
        token: u32,
        out: *mut u8,
        capacity: u32,
    ) -> i32 {
        match self {
            Backing::Card => tracks.peaks(pool, handle, index, token, out, capacity),
            Backing::Store(_) => match table.with(core, |t| t.peak_info(handle, index, token)) {
                Ok(c) => StorePool::peaks(overviews, c, index, token, out, capacity),
                Err(error) => error,
            },
        }
    }

    /// The module with consumer id `consumer` is detached from the service.
    pub(crate) fn detach<C: CoreApi>(&mut self, core: &C, table: &PoolCell, consumer: u8) {
        match self {
            Backing::Card => {}
            Backing::Store(pool) => pool.release(core, table, consumer),
        }
    }

    /// Give back what module record `module` holds: its tracks, pool references and peak window.
    pub(crate) fn release<C: CoreApi>(
        &mut self,
        core: &C,
        table: &PoolCell,
        tracks: &mut Tracks,
        pool: &Pool,
        peaks: &mut PeakWindows,
        module: usize,
    ) {
        match self {
            // a store's module is given back by `detach`
            Backing::Store(_) => {}
            Backing::Card => {
                // the window of each client is stopped in the walk of its teardown, before its slot is free (as the old `remove` did)
                tracks.release(core, pool, module, |client| peaks.reset(core, client));
                tracks.mirror(core, table);
            }
        }
    }

    /// One step of the pools, in the early phase of the UI pass.
    pub(crate) fn tick<C: CoreApi>(
        &mut self,
        core: &C,
        table: &PoolCell,
        tracks: &mut Tracks,
        pool: &Pool,
        overviews: &mut Overviews,
        phase: u32,
    ) {
        if phase != tick_phase::EARLY {
            return;
        }
        match self {
            Backing::Store(store) => store.tick(core, table, overviews),
            Backing::Card => {
                if pool.present() {
                    // the requests of the calls of a module first, then one step of every track, then what a call reads is the new state
                    tracks.intake(core, table);
                    tracks.tick(core, pool);
                    tracks.mirror(core, table);
                }
            }
        }
    }
}
