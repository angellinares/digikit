use core::ffi::CStr;
use dkrt_abi::core_api::{CoreApi, LOG_INFO};
use dkrt_abi::peer_audio::{PeerAudio, Reply, Ticket};
use dkrt_abi::store_reader::{Sector, StoreReader};
use dkrt_sdk::{logk, sample_tracks::PATH};
use dkrt_sdk::{E_BUSY, E_CONTRACT, E_LOST, E_NOT_FOUND, E_POOL, E_SEL_PATH};

use super::overview::Overview;
use super::publication::Publication;
use crate::table::{PoolCell, Req};

enum Change {
    Load(Publication),
    Clear(Ticket),
}

pub(crate) struct PeerPool {
    peer: PeerAudio,
    reader: StoreReader,
    client: u8,
    last_generation: u32,
    change: Option<Change>,
    clear: bool,
    overview: Overview,
    buffer: Sector,
}

impl PeerPool {
    /// The resident transport and leased file reader must both be installed.
    pub(crate) fn from_info<C: CoreApi>(core: &C) -> Option<Self> {
        Some(Self {
            // SAFETY: the contents of the image info table are supplied by Patchkit.
            peer: unsafe { PeerAudio::from_info(core) }?,
            reader: unsafe { StoreReader::from_info(core) }?,
            client: 0,
            last_generation: 0,
            change: None,
            clear: false,
            overview: Overview::new(),
            buffer: Sector::zeroed(),
        })
    }

    /// One client can own the peer's published PCM. The two banks let it replace
    /// the sample while its former generation is still playing.
    pub(crate) fn open<C: CoreApi>(&mut self, core: &C, table: &PoolCell) -> i32 {
        let client = core.current_source();
        if client == 0 {
            return E_NOT_FOUND;
        }
        if self.client != 0 && self.client != client {
            return E_POOL;
        }
        // A replacement can open and queue its path while an old generation
        // clears. The tick keeps that request behind the clear acknowledgment.
        self.client = client;
        table.with(core, |t| t.open_peer());
        1
    }

    pub(crate) fn release<C: CoreApi>(&mut self, core: &C, table: &PoolCell, client: u8) {
        if self.client == 0 || self.client != client {
            return;
        }
        self.client = 0;
        self.clear = true;
        table.with(core, |t| t.close_peer());
    }

    pub(crate) unsafe fn peaks(&self, token: u32, out: *mut u8, capacity: u32) -> i32 {
        let Some(bins) = self.overview.bins(token) else {
            return dkrt_sdk::E_CHANGED;
        };
        let bytes = core::mem::size_of_val(bins);
        if out.is_null() || (capacity as usize) < bytes {
            return E_CONTRACT;
        }
        core::ptr::copy_nonoverlapping(bins.as_ptr().cast::<u8>(), out, bytes);
        bins.len() as i32
    }

    pub(crate) fn tick<C: CoreApi>(&mut self, core: &C, table: &PoolCell) {
        let mut status = None;
        match &mut self.change {
            Some(Change::Load(load)) => match load.acknowledged() {
                Ok(false) => return,
                Ok(true) => {}
                Err(e) => {
                    self.change = None;
                    status = Some(Err(e));
                }
            },
            Some(Change::Clear(ticket)) => match ticket.poll() {
                Reply::Pending => return,
                Reply::Acknowledged => {
                    self.change = None;
                    self.clear = false;
                }
                Reply::Refused(_) => self.change = None,
            },
            None => {}
        }
        // A preflight refusal leaves the previous playback generation alone,
        // as on the standard backing. An accepted replacement fences notes.
        if self.clear {
            self.clear_sample();
            return;
        }
        let mut path = [0u8; PATH];
        let request = table.with(core, |t| t.take_request(&mut path));

        match request {
            Some((_, _, Req::Select, len)) => {
                let file = CStr::from_bytes_with_nul(&path[..=len])
                    .map_err(|_| E_SEL_PATH)
                    .and_then(|path| {
                        Publication::start(
                            &self.peer,
                            &self.reader,
                            path,
                            &mut self.buffer,
                            self.last_generation,
                        )
                    });
                match file {
                    Ok(load) => {
                        self.last_generation = load.generation();
                        self.overview.begin(load.generation(), load.frames());
                        table.with(core, |t| t.peer_loading());
                        self.change = Some(Change::Load(load));
                        status = None;
                    }
                    Err(E_BUSY) => {
                        self.change = None;
                        table.with(core, |t| t.retry_peer());
                        status = None;
                    }
                    Err(e) => {
                        self.change = None;
                        status = Some(Err(e));
                    }
                }
            }
            Some((_, _, Req::Unbind, _)) => {
                self.clear_sample();
                return;
            }
            _ => {
                if let Some(Change::Load(load)) = &mut self.change {
                    match load.step(&self.peer, &mut self.buffer, &mut self.overview) {
                        Ok(None) | Err(E_BUSY) => {}
                        Ok(Some(info)) => {
                            self.change = None;
                            status = Some(Ok(info));
                        }
                        Err(e) => {
                            self.change = None;
                            status = Some(Err(e));
                        }
                    }
                }
            }
        }

        if let Some(status) = status {
            let (code, frames, token) = match status {
                Ok(info) => (0, info.frames, info.token),
                Err(error) => (error, 0, self.last_generation),
            };
            // Same event as the SHARC backing; no per-chunk traffic.
            unsafe {
                core.log(
                    logk::POOL_LOAD,
                    if code == 0 { LOG_INFO } else { logk::F_ERROR },
                    [u32::from(self.client) << 8, code as u32, frames, 0, token],
                )
            }
            table.with(core, |t| t.finish_peer(status));
        }
    }

    fn clear_sample(&mut self) {
        self.change = None;
        self.clear = true;
        match self.peer.snapshot() {
            Ok(s) if s.sample_generation() == 0 => {
                self.clear = false;
            }
            Ok(s) => {
                if let Ok(ticket) = self.peer.clear_sample(s.sample_generation()) {
                    self.change = Some(Change::Clear(ticket));
                }
            }
            Err(E_CONTRACT | E_LOST) => {
                self.clear = false;
            }
            Err(_) => {}
        }
    }
}
