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
mod payloads;
use host::Spec;
pub(crate) use host::{voices, Host};
use installation::{Installation, Phase};
use payloads::Payloads;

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

/// About `INSTALLATIONS * PAYLOAD_BYTES` (66 KiB), all of it the payload buffers: the state is made in the service's slot (`init_in`) and never built
/// or moved by value on the firmware task's stack (a move of it overran the stack and the TCBs behind it).
pub(crate) struct PeerVoices<H: Host = VoiceHost> {
    /// `None` only in a state made by `absent` (a host test of the owner); `init_in` always has one.
    host: Option<H>,
    installations: [Option<Installation>; INSTALLATIONS],
    /// The packed voice of each installation, kept until the host has taken it (its first call copies it).
    payloads: Payloads,
    /// The load order of the next staged installation.
    next_order: u32,
}

impl<H: Host> PeerVoices<H> {
    /// A state with no host, by value: for an owner a host test builds (`Machines::new`). The firmware path never calls it: it uses `init_in`.
    pub(crate) fn absent() -> Self {
        Self {
            host: None,
            installations: [None; INSTALLATIONS],
            payloads: Payloads::new(),
            next_order: 0,
        }
    }

    #[cfg(test)]
    pub(crate) fn new(host: H) -> Self {
        let mut voices = Self::absent();
        voices.host = Some(host);
        voices
    }

    /// Makes the state at `at` field by field, so nothing of it is built on the stack.
    ///
    /// # Safety
    /// `at` is valid for writes of a `PeerVoices<H>` whose payload bytes are initialized (the owner's slot is zero filled before).
    pub(crate) unsafe fn init_in(at: *mut Self, host: H) {
        core::ptr::addr_of_mut!((*at).host).write(Some(host));
        let installations =
            core::ptr::addr_of_mut!((*at).installations).cast::<Option<Installation>>();
        let mut i = 0;
        while i < INSTALLATIONS {
            installations.add(i).write(None);
            i += 1;
        }
        Payloads::init_in(core::ptr::addr_of_mut!((*at).payloads));
        core::ptr::addr_of_mut!((*at).next_order).write(0);
    }

    #[cfg(test)]
    pub(crate) fn host_mut(&mut self) -> &mut H {
        self.host.as_mut().expect("a host")
    }

    /// Whether a voice host is set.
    pub(crate) fn present(&self) -> bool {
        self.host.is_some()
    }

    /// `len` is the whole packed voice, header included.
    pub(crate) fn check(&self, len: usize) -> Result<(), Status> {
        let code = len.saturating_sub(HEADER_BYTES);
        let Some(host) = self.host.as_ref() else {
            return Err(dkrt_sdk::E_NO_DSP);
        };
        if valid_code_len(code) && len <= host.payload_bytes_max() as usize {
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
    #[cfg(test)]
    pub(crate) fn active_type(&self, owner: ConsumerId) -> Option<u32> {
        let n = self.installations[self.index_of(owner)?]?;
        (n.phase == Phase::Active).then_some(n.ty)
    }

    /// Whether installation `at` is the oldest one the host has not taken: the host takes the payloads one at a time, in load order.
    fn first_waiting(&self, at: usize) -> bool {
        let Some(me) = self.installations[at] else {
            return false;
        };
        let mut i = 0;
        while i < INSTALLATIONS {
            if let Some(n) = self.installations[i] {
                if n.phase == Phase::Staged && (n.order.wrapping_sub(me.order) as i32) < 0 {
                    return false;
                }
            }
            i += 1;
        }
        true
    }

    /// Copies the packed voice into the installation's own buffer and makes the first install call when no older payload waits for
    /// the host: it refuses only on real limits (a voice per module, a free slot). `ty` is the machine type the module's machine has
    /// in the firmware's tables.
    pub(crate) fn stage(
        &mut self,
        owner: ConsumerId,
        _key: u32,
        ty: u32,
        bytes: &[u8],
    ) -> Result<(), Status> {
        // one voice for each module
        if self.index_of(owner).is_some() {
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
        self.payloads.store(free, bytes);
        let order = self.next_order;
        self.next_order = order.wrapping_add(1);
        self.installations[free] = Some(Installation {
            owner,
            ty,
            phase: Phase::Staged,
            spec: Spec::new(u32::from(owner.get())),
            held: false,
            order,
        });
        if self.first_waiting(free) {
            // a refusal frees the slot: the loader fails this load
            let mut n = self.installations[free].ok_or(dkrt_sdk::E_NOT_FOUND)?;
            let host = self.host.as_mut().ok_or(dkrt_sdk::E_NO_DSP)?;
            if let Err(error) = n.install(host, self.payloads.get(free)) {
                self.installations[free] = None;
                return Err(error);
            }
            self.installations[free] = Some(n);
        }
        Ok(())
    }

    pub(crate) fn activate(&mut self, owner: ConsumerId) -> Result<bool, Status> {
        let at = self.index_of(owner).ok_or(dkrt_sdk::E_NOT_FOUND)?;
        let mut n = self.installations[at].ok_or(dkrt_sdk::E_NOT_FOUND)?;
        // An `if` chain: a `match` on the phase compiles to a jump table of data words, which the object check refuses in code.
        if n.phase == Phase::Retiring {
            return Err(E_BUSY);
        }
        if let Phase::Failed(error) = n.phase {
            return Err(error);
        }
        if n.phase == Phase::Staged && !self.first_waiting(at) {
            return Ok(false); // an older payload goes to the host first
        }
        if n.phase == Phase::Staged || n.phase == Phase::Installing {
            let host = self.host.as_mut().ok_or(dkrt_sdk::E_NO_DSP)?;
            if let Err(error) = n.install(host, self.payloads.get(at)) {
                n.phase = Phase::Failed(error);
                self.installations[at] = Some(n);
                return Err(error);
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
            let host = self.host.as_mut().ok_or(dkrt_sdk::E_NO_DSP)?;
            match host.retire(n.ty)? {
                Step::Done(()) => {}
                Step::Loading => return Ok(false),
            }
        }
        self.installations[at] = None;
        Ok(true)
    }
}

#[cfg(test)]
mod real_host;
#[cfg(test)]
mod tests;
