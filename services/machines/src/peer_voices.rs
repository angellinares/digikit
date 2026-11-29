//! The voice types of the loaded run-time machines on the voice host (`VoiceHost`): one installation per module with a peer voice, installed
//! for the machine type the firmware's tables give that machine (its sticky assignment, `assign.rs`) when the module loads, retired when it
//! unloads. The host reads the type of each track from the stock frame in every block and plays the voice installed for it, as the DSP host
//! reads the voice rows (`dsp/`): the service selects no track and binds nothing. The host owns the placed code and the transport; the table
//! owns the installation of each module and the payload until the host has taken it.
use dkneeds::peer_voice::{valid_code_len, Header, HEADER_BYTES};
use dkrt_abi::core_api::CoreApi;
use dkrt_abi::provider::{ConsumerId, Status};
use dkrt_sdk::voice_host::{Step, VoiceHost};
use dkrt_sdk::{E_BUSY, E_DSP_FORMAT, E_NOMEM};

mod host;
mod installation;
pub(crate) use host::{voices, Host};
use host::{Spec, PAYLOAD_BYTES};
use installation::{Installation, Phase};

/// The installations at once: one for each run-time machine type of a device (the types its rows reserve).
const INSTALLATIONS: usize = 8;

/// The machine type that machine `key` of the module being loaded has: the number the sticky assignment gave it (`assign.rs`), the one the machine's rows and the
/// kit carry. `E_NOMEM` when no run-time machine type was free for it.
pub(crate) fn machine_type<C: CoreApi>(core: &C, key: u32) -> Result<u32, Status> {
    // SAFETY: the assignment is this crate's table, filled at `settle`
    match unsafe { crate::assign::resolve(core, key) } {
        0 => Err(E_NOMEM),
        ty => Ok(ty),
    }
}

pub(crate) struct PeerVoices<H: Host = VoiceHost> {
    host: H,
    installations: [Option<Installation>; INSTALLATIONS],
    /// The packed voice of the installation that the host has not taken yet (`staging`): the host copies it during its first call.
    payload: [u8; PAYLOAD_BYTES],
    len: usize,
    staging: Option<usize>,
}

impl<H: Host> PeerVoices<H> {
    pub(crate) fn new(host: H) -> Self {
        Self {
            host,
            installations: [None; INSTALLATIONS],
            payload: [0; PAYLOAD_BYTES],
            len: 0,
            staging: None,
        }
    }

    /// `len` is the whole packed voice, header included.
    pub(crate) fn check(&self, len: usize) -> Result<(), Status> {
        let code = len.saturating_sub(HEADER_BYTES);
        if valid_code_len(code) && len <= self.host.payload_bytes_max() as usize {
            Ok(())
        } else {
            Err(E_DSP_FORMAT)
        }
    }

    fn index_of(&self, owner: ConsumerId) -> Option<usize> {
        let mut i = 0;
        while i < INSTALLATIONS {
            if self.installations[i].is_some_and(|n| n.owner == owner) {
                return Some(i);
            }
            i += 1;
        }
        None
    }

    /// The machine type that `owner`'s voice is installed for, once the host has finished installing it.
    pub(crate) fn active_type(&self, owner: ConsumerId) -> Option<u32> {
        let n = self.installations[self.index_of(owner)?]?;
        (n.phase == Phase::Active).then_some(n.ty)
    }

    /// Copies the packed voice and makes the first install call now: the host copies the payload during it. `ty` is the machine type
    /// the module's machine has in the firmware's tables.
    pub(crate) fn stage(
        &mut self,
        owner: ConsumerId,
        key: u32,
        ty: u32,
        bytes: &[u8],
    ) -> Result<(), Status> {
        // one voice for each module, and one payload copy that waits for the host at a time
        if self.index_of(owner).is_some() || self.staging.is_some() {
            return Err(E_BUSY);
        }
        let mut free = 0;
        while free < INSTALLATIONS && self.installations[free].is_some() {
            free += 1;
        }
        if free == INSTALLATIONS {
            return Err(E_NOMEM);
        }
        self.check(bytes.len())?;
        Header::parse(bytes, bytes.len()).map_err(|_| E_DSP_FORMAT)?;
        self.payload[..bytes.len()].copy_from_slice(bytes);
        self.len = bytes.len();
        let mut n = Installation {
            owner,
            key,
            ty,
            phase: Phase::Staged,
            spec: Spec::new(u32::from(owner.get())),
            held: false,
        };
        n.install(&mut self.host, &self.payload[..self.len])?;
        self.installations[free] = Some(n);
        self.staging = (n.phase == Phase::Staged).then_some(free);
        Ok(())
    }

    pub(crate) fn activate(&mut self, owner: ConsumerId) -> Result<bool, Status> {
        let at = self
            .index_of(owner)
            .ok_or(dkrt_sdk::E_NOT_FOUND)?;
        let mut n = self.installations[at].ok_or(dkrt_sdk::E_NOT_FOUND)?;
        // An `if` chain: a `match` on the phase compiles to a jump table of data words, which the object check refuses in code.
        if n.phase == Phase::Retiring {
            return Err(E_BUSY);
        }
        if let Phase::Failed(error) = n.phase {
            return Err(error);
        }
        if n.phase == Phase::Staged || n.phase == Phase::Installing {
            if let Err(error) = n.install(&mut self.host, &self.payload[..self.len]) {
                n.phase = Phase::Failed(error);
                self.installations[at] = Some(n);
                if self.staging == Some(at) {
                    self.staging = None;
                }
                return Err(error);
            }
            if n.phase != Phase::Staged && self.staging == Some(at) {
                self.staging = None;
            }
        }
        if n.phase == Phase::Installed {
            n.phase = Phase::Active;
        }
        self.installations[at] = Some(n);
        Ok(n.phase == Phase::Active)
    }

    /// Retires the type until the host answers OK; this also cancels an install that has not finished.
    pub(crate) fn retire(&mut self, owner: ConsumerId) -> Result<bool, Status> {
        let Some(at) = self.index_of(owner) else {
            return Ok(true);
        };
        let Some(mut n) = self.installations[at] else {
            return Ok(true);
        };
        // The tracks of the type play silence from the retire on; nothing plays it to a new track meanwhile.
        n.phase = Phase::Retiring;
        self.installations[at] = Some(n);
        if n.held {
            match self.host.retire(n.ty)? {
                Step::Done(()) => {}
                Step::Loading => return Ok(false),
            }
        }
        self.installations[at] = None;
        if self.staging == Some(at) {
            self.staging = None;
        }
        Ok(true)
    }
}

#[cfg(test)]
mod real_host;
#[cfg(test)]
mod tests;
