//! One module's voice on the voice host: the machine type it is installed for, how far the host is, and what it takes to finish.
use super::host::{Host, Spec};
use dkrt_abi::provider::{ConsumerId, Status};
use dkrt_sdk::voice_host::InstallStep;
use dkrt_sdk::E_CONTRACT;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Phase {
    /// The host has not taken the payload yet (it was busy, or an older one goes first): the table still keeps it.
    Staged,
    /// The host answered LOADING with the type held for this install.
    Installing,
    /// The host finished; `activate` exposes it.
    Installed,
    Active,
    Retiring,
    Failed(Status),
}

#[derive(Clone, Copy)]
pub(super) struct Installation {
    pub(super) owner: ConsumerId,
    /// The machine type the host plays the voice for: the type of the track's machine in the firmware's tables.
    pub(super) ty: u32,
    pub(super) phase: Phase,
    pub(super) spec: Spec,
    /// The host holds the type for this install (it answered Done or Loading with it): a retire must free it.
    pub(super) held: bool,
    /// The load order: the host takes the payloads of staged installations oldest first (wrapping difference).
    pub(super) order: u32,
}

impl Installation {
    /// One install call: the first with the payload, then continuations by type. A busy host (`Loading(0)`) is tried again at the
    /// next pass. After an error the host holds no type for this install.
    pub(super) fn install(&mut self, host: &mut impl Host, payload: &[u8]) -> Result<(), Status> {
        let step = if self.phase == Phase::Staged {
            host.install(Some(payload), &self.spec, self.ty)
        } else {
            host.install(None, &self.spec, self.ty)
        };
        match step {
            Ok(InstallStep::Done(ty)) => {
                if ty != self.ty {
                    return Err(E_CONTRACT); // the host plays exactly the requested type
                }
                self.held = true;
                self.phase = Phase::Installed;
                Ok(())
            }
            Ok(InstallStep::Loading(0)) => Ok(()),
            Ok(InstallStep::Loading(ty)) => {
                if ty != self.ty {
                    return Err(E_CONTRACT);
                }
                self.held = true;
                self.phase = Phase::Installing;
                Ok(())
            }
            Err(error) => {
                self.held = false;
                Err(error)
            }
        }
    }
}
