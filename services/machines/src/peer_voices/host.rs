//! The calls the machines service makes on the voice host (`VoiceHost`), as a trait so a test gives a fake.
use dkneeds::peer_voice::{HEADER_BYTES, MAX_CODE_BYTES};
use dkrt_abi::provider::Status;
use dkrt_sdk::dsp_host::DspHost;
use dkrt_sdk::voice_host::{Install, InstallStep, Step, VoiceHost, RANGES};
use dkrt_sdk::E_RANGE;

/// The packed voice of one module: its header and the largest code the host takes.
pub(crate) const PAYLOAD_BYTES: usize = HEADER_BYTES + MAX_CODE_BYTES;

/// The largest knob word the voice host accepts as a range maximum (`voice_host.c` refuses more).
const KNOB_MAX: i32 = 0xffff;

/// The calls this owner makes on the voice host (`VoiceHost`).
pub(crate) trait Host {
    fn payload_bytes_max(&self) -> u32;
    /// `payload` is the packed voice of the first call and `None` of a continuation (a null payload). `ty` is the machine type the
    /// voice is installed for: the host uses exactly it or refuses.
    fn install(
        &mut self,
        payload: Option<&[u8]>,
        spec: &Spec,
        ty: u32,
    ) -> Result<InstallStep, Status>;
    fn retire(&mut self, ty: u32) -> Result<Step<()>, Status>;
}

/// What an install request carries besides the payload.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Spec {
    pub(crate) ranges: [(i32, i32); RANGES],
    pub(crate) cost: u32,
    /// The consumer id (module record id) that installs the type: the name SampleStore calls use for it.
    pub(crate) owner: u32,
}

impl Spec {
    /// The host reads the voice description from the payload header. The request holds no parameter ranges of the machine: each
    /// range is the widest the host accepts for a knob word (0..=KNOB_MAX; the host refuses a negative minimum or a maximum above
    /// 0xffff), so the host clamps nothing. The machine's real [[param]] ranges come with the runtime session's machines switch.
    /// The cost is 0, unknown here: the module's `dsp_cost_voice` is not reachable either.
    pub(crate) fn new(owner: u32) -> Self {
        Self {
            ranges: [(0, KNOB_MAX); RANGES],
            cost: 0,
            owner,
        }
    }
}

/// The voice part of the `dsp_host` table the image info table gave (`table` is `core.info(dsp_host::NAME_HASH)`): `None` when the
/// host is absent or offers no voices.
///
/// # Safety
/// As `DspHost::from_info`.
pub(crate) unsafe fn voices(table: *const u8) -> Option<VoiceHost> {
    DspHost::from_info(table).ok()?.voices()
}

impl Host for VoiceHost {
    fn payload_bytes_max(&self) -> u32 {
        VoiceHost::payload_bytes_max(self)
    }
    fn install(
        &mut self,
        payload: Option<&[u8]>,
        spec: &Spec,
        ty: u32,
    ) -> Result<InstallStep, Status> {
        let first = Install::new(payload.unwrap_or(&[]), &spec.ranges, spec.cost, spec.owner)
            .ok_or(E_RANGE)?;
        let request = if payload.is_some() {
            first
        } else {
            first.continuation()
        };
        VoiceHost::install(self, &request, ty)
    }
    fn retire(&mut self, ty: u32) -> Result<Step<()>, Status> {
        VoiceHost::retire(self, ty)
    }
}
