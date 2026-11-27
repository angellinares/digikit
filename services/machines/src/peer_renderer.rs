//! One owner's voice type on the voice host (`VoiceHost`): install, bind a track, retire. The host owns the placed code and the
//! transport. This object owns the held type and the payload until the host has taken it.
use dkneeds::peer_voice::{valid_code_len, Header, HEADER_BYTES, MAX_CODE_BYTES};
use dkrt_abi::provider::{ConsumerId, Status};
use dkrt_sdk::voice_host::{Install, InstallStep, MachineDesc, Step, VoiceHost, RANGES};
use dkrt_sdk::{E_BUSY, E_CONTRACT, E_DSP_FORMAT, E_NOT_FOUND, E_RANGE};

/// The largest knob word the voice host accepts as a range maximum (`voice_host.c` refuses more).
const KNOB_MAX: i32 = 0xffff;

mod lane;
use lane::Lane;

/// The calls this owner makes on the voice host (`VoiceHost`), so a test gives a fake.
pub(crate) trait Host {
    fn tracks(&self) -> u32;
    fn payload_bytes_max(&self) -> u32;
    /// `payload` is the packed voice of the first call and `None` of a continuation (a null payload).
    fn install(
        &mut self,
        payload: Option<&[u8]>,
        spec: &Spec,
        requested: u32,
    ) -> Result<InstallStep, Status>;
    fn bind(&mut self, track: u32, ty: u32) -> Result<Step<()>, Status>;
    fn retire(&mut self, ty: u32) -> Result<Step<()>, Status>;
}

/// What an install request carries besides the payload.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Spec {
    desc: MachineDesc,
    ranges: [(i32, i32); RANGES],
    cost: u32,
    /// The consumer id (module record id) that installs the type: the name SampleStore calls use for it.
    owner: u32,
}

impl Host for VoiceHost {
    fn tracks(&self) -> u32 {
        VoiceHost::tracks(self) as u32
    }
    fn payload_bytes_max(&self) -> u32 {
        VoiceHost::payload_bytes_max(self)
    }
    fn install(
        &mut self,
        payload: Option<&[u8]>,
        spec: &Spec,
        requested: u32,
    ) -> Result<InstallStep, Status> {
        let first = Install::new(
            payload.unwrap_or(&[]),
            &spec.desc,
            &spec.ranges,
            spec.cost,
            spec.owner,
        )
        .ok_or(E_RANGE)?;
        let request = if payload.is_some() {
            first
        } else {
            first.continuation()
        };
        VoiceHost::install(self, &request, requested)
    }
    fn bind(&mut self, track: u32, ty: u32) -> Result<Step<()>, Status> {
        VoiceHost::bind(self, track, ty)
    }
    fn retire(&mut self, ty: u32) -> Result<Step<()>, Status> {
        VoiceHost::retire(self, ty)
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Phase {
    /// The host has not taken the first call yet (it was busy): the payload is still kept.
    Staged,
    /// The host answered LOADING with the type held for this install.
    Installing,
    /// The host finished; `activate` exposes it.
    Installed,
    Active,
    Retiring,
    Failed(Status),
}

struct Publication {
    owner: ConsumerId,
    key: u32,
    /// The voice type the host holds for this publication; 0 while it holds none.
    ty: u32,
    phase: Phase,
    payload: [u8; HEADER_BYTES + MAX_CODE_BYTES],
    len: usize,
    spec: Spec,
    lane: Lane,
}

pub(crate) struct Renderer<H: Host = VoiceHost> {
    host: H,
    publication: Option<Publication>,
}

fn word(bytes: &[u8], index: usize) -> u32 {
    let w = &bytes[index * 4..index * 4 + 4];
    u32::from_be_bytes([w[0], w[1], w[2], w[3]])
}

impl<H: Host> Renderer<H> {
    pub(crate) fn new(host: H) -> Self {
        Self {
            host,
            publication: None,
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

    /// Copies the packed voice and makes the first install call now: the host copies the payload during it.
    pub(crate) fn stage(
        &mut self,
        owner: ConsumerId,
        key: u32,
        bytes: &[u8],
    ) -> Result<(), Status> {
        if self.publication.is_some() {
            return Err(E_BUSY);
        }
        self.check(bytes.len())?;
        Header::parse(bytes, bytes.len()).map_err(|_| E_DSP_FORMAT)?;
        // The header holds the module's `dk_machine_desc` words but not its stack and call depth, which stay 0. It holds no
        // parameter ranges either: each range is the widest the host accepts for a knob word (0..=KNOB_MAX; the host refuses
        // a negative minimum or a maximum above 0xffff), so the host clamps nothing. The machine's real [[param]] ranges come
        // with the runtime session's machines switch. The cost is 0, unknown here: the module's `dsp_cost_voice` is not
        // reachable either.
        let spec = Spec {
            desc: MachineDesc::new(
                word(bytes, 7),
                word(bytes, 8),
                word(bytes, 9),
                word(bytes, 10),
                0,
                0,
            ),
            ranges: [(0, KNOB_MAX); RANGES],
            cost: 0,
            owner: u32::from(owner.get()),
        };
        let mut payload = [0; HEADER_BYTES + MAX_CODE_BYTES];
        payload[..bytes.len()].copy_from_slice(bytes);
        let mut p = Publication {
            owner,
            key,
            ty: 0,
            phase: Phase::Staged,
            payload,
            len: bytes.len(),
            spec,
            lane: Lane::new(),
        };
        p.install(&mut self.host)?;
        self.publication = Some(p);
        Ok(())
    }

    /// A lane can only bind the type the host has finished installing.
    pub(crate) fn active(&self) -> Option<(ConsumerId, u32, u32)> {
        let p = self.publication.as_ref()?;
        (p.phase == Phase::Active).then_some((p.owner, p.key, p.ty))
    }

    pub(crate) fn owns_track(&self, track: u32) -> bool {
        self.publication
            .as_ref()
            .is_some_and(|p| p.phase == Phase::Active && p.lane.owns(track))
    }

    pub(crate) fn affects_track(&self, track: u32) -> bool {
        self.publication
            .as_ref()
            .is_some_and(|p| p.phase == Phase::Active && p.lane.affects(track))
    }

    /// `generation` is the voice type from [`Renderer::active`]; track 0 gives the lane back to the stock machine.
    pub(crate) fn select(&mut self, generation: u32, track: u32) -> Result<(), Status> {
        let p = self
            .publication
            .as_mut()
            .filter(|p| p.phase == Phase::Active && p.ty == generation)
            .ok_or(E_NOT_FOUND)?;
        p.lane.select(track, self.host.tracks())
    }

    pub(crate) fn advance_lane(&mut self) {
        if let Some(p) = self
            .publication
            .as_mut()
            .filter(|p| p.phase == Phase::Active)
        {
            p.lane.advance(&mut self.host, p.ty, false);
        }
    }

    pub(crate) fn activate(&mut self, owner: ConsumerId) -> Result<bool, Status> {
        let p = self
            .publication
            .as_mut()
            .filter(|p| p.owner == owner)
            .ok_or(E_NOT_FOUND)?;
        // An `if` chain: a `match` on the phase compiles to a jump table of data words, which the object check refuses in code.
        if p.phase == Phase::Retiring {
            return Err(E_BUSY);
        }
        if let Phase::Failed(error) = p.phase {
            return Err(error);
        }
        if p.phase == Phase::Staged || p.phase == Phase::Installing {
            if let Err(error) = p.install(&mut self.host) {
                p.phase = Phase::Failed(error);
                return Err(error);
            }
        }
        if p.phase == Phase::Installed {
            p.phase = Phase::Active;
        }
        Ok(p.phase == Phase::Active)
    }

    /// Retires the type until the host answers OK; this also cancels an install that has not finished.
    pub(crate) fn retire(&mut self, owner: ConsumerId) -> Result<bool, Status> {
        let Some(p) = self.publication.as_mut().filter(|p| p.owner == owner) else {
            return Ok(true);
        };
        // Do not make this type available to any new lane during teardown.
        p.phase = Phase::Retiring;
        if !p.lane.advance(&mut self.host, p.ty, true) {
            return Ok(false);
        }
        if p.ty != 0 {
            match self.host.retire(p.ty)? {
                Step::Done(()) => {}
                Step::Loading => return Ok(false),
            }
        }
        self.publication = None;
        Ok(true)
    }
}

impl Publication {
    /// One install call: the first with the payload, then continuations by type. A busy host (`Loading(0)`) is tried again at
    /// the next pass. After an error the host holds no type for this install.
    fn install(&mut self, host: &mut impl Host) -> Result<(), Status> {
        let step = match self.phase {
            Phase::Staged => host.install(Some(&self.payload[..self.len]), &self.spec, 0),
            _ => host.install(None, &self.spec, self.ty),
        };
        match step {
            Ok(InstallStep::Done(0)) => Err(E_CONTRACT),
            Ok(InstallStep::Done(ty)) => {
                self.ty = ty;
                self.phase = Phase::Installed;
                Ok(())
            }
            Ok(InstallStep::Loading(0)) => Ok(()),
            Ok(InstallStep::Loading(ty)) => {
                self.ty = ty;
                self.phase = Phase::Installing;
                Ok(())
            }
            Err(error) => {
                self.ty = 0;
                Err(error)
            }
        }
    }
}

#[cfg(test)]
mod real_host;
#[cfg(test)]
mod tests;
