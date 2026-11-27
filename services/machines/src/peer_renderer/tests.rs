use super::*;
use dkrt_sdk::E_NOMEM;
use std::collections::VecDeque;

#[derive(Debug, PartialEq, Eq)]
enum Call {
    /// The payload bytes (None: a continuation), the requested type, the description words.
    Install(Option<std::vec::Vec<u8>>, u32, MachineDesc),
    Bind(u32, u32),
    Retire(u32),
}

#[derive(Default)]
struct FakeHost {
    calls: std::vec::Vec<Call>,
    /// The `owner` of each install call.
    owners: std::vec::Vec<u32>,
    /// The ranges of each install call.
    ranges: std::vec::Vec<[(i32, i32); RANGES]>,
    installs: VecDeque<Result<InstallStep, Status>>,
    binds: VecDeque<Result<Step<()>, Status>>,
    retires: VecDeque<Result<Step<()>, Status>>,
}

impl Host for FakeHost {
    fn tracks(&self) -> u32 {
        8
    }
    fn payload_bytes_max(&self) -> u32 {
        HEADER_BYTES as u32 + 16
    }
    fn install(
        &mut self,
        payload: Option<&[u8]>,
        spec: &Spec,
        requested: u32,
    ) -> Result<InstallStep, Status> {
        self.owners.push(spec.owner);
        self.ranges.push(spec.ranges);
        self.calls.push(Call::Install(
            payload.map(<[u8]>::to_vec),
            requested,
            spec.desc,
        ));
        self.installs.pop_front().expect("an install reply")
    }
    fn bind(&mut self, track: u32, ty: u32) -> Result<Step<()>, Status> {
        self.calls.push(Call::Bind(track, ty));
        self.binds.pop_front().unwrap_or(Ok(Step::Done(())))
    }
    fn retire(&mut self, ty: u32) -> Result<Step<()>, Status> {
        self.calls.push(Call::Retire(ty));
        self.retires.pop_front().unwrap_or(Ok(Step::Done(())))
    }
}

const OWNER: ConsumerId = ConsumerId::new(1);
const OTHER: ConsumerId = ConsumerId::new(2);
const KEY: u32 = 10;
const TY: u32 = 3;

/// A packed voice of `code` bytes: the header words the service reads, then the code.
fn voice(code: &[u8]) -> std::vec::Vec<u8> {
    let mut words = [0u32; HEADER_BYTES / 4];
    words[0] = dkneeds::peer_voice::MAGIC;
    words[1] = dkneeds::peer_voice::ABI;
    words[2] = 5; // device
    words[3] = KEY;
    words[4] = 0; // note_on
    words[5] = 0; // render
    words[6] = 1; // contract
    words[7] = 7; // n_params
    words[8] = 4; // voices
    words[9] = 64; // state_bytes
    words[10] = 16; // state_clear_bytes
    words[11] = code.len() as u32;
    let mut out: std::vec::Vec<u8> = words.iter().flat_map(|w| w.to_be_bytes()).collect();
    out.extend_from_slice(code);
    out
}

fn desc() -> MachineDesc {
    MachineDesc::new(7, 4, 64, 16, 0, 0)
}

fn renderer(host: FakeHost) -> Renderer<FakeHost> {
    Renderer::new(host)
}

fn active(installs: &[Result<InstallStep, Status>]) -> Renderer<FakeHost> {
    let mut host = FakeHost::default();
    host.installs.extend(installs.iter().copied());
    let mut r = renderer(host);
    r.stage(OWNER, KEY, &voice(&[1, 2, 3, 4])).unwrap();
    while r.activate(OWNER) == Ok(false) {}
    assert_eq!(r.active(), Some((OWNER, KEY, TY)));
    r.host.calls.clear();
    r
}

#[test]
fn stage_makes_the_first_install_call_with_the_whole_section_and_keeps_the_type() {
    let section = voice(&[1, 2, 3, 4]);
    let mut host = FakeHost::default();
    host.installs.push_back(Ok(InstallStep::Loading(TY)));
    let mut r = renderer(host);
    r.stage(OWNER, KEY, &section).unwrap();
    assert_eq!(
        r.host.calls,
        [Call::Install(Some(section.clone()), 0, desc())]
    );
    assert_eq!(r.host.owners, [u32::from(OWNER.get())]);
    // the voice host refuses a range outside 0..=0xffff (voice_host.c), so no install may carry one
    assert!(r.host.ranges[0]
        .iter()
        .all(|&(min, max)| 0 <= min && min <= max && max <= 0xffff));
    assert_eq!(r.stage(OTHER, KEY, &section), Err(E_BUSY));
    assert_eq!(r.activate(OTHER), Err(E_NOT_FOUND));
    assert_eq!(r.active(), None);
}

#[test]
fn activation_continues_by_type_without_a_payload_until_done() {
    let mut host = FakeHost::default();
    host.installs.extend([
        Ok(InstallStep::Loading(TY)),
        Ok(InstallStep::Loading(TY)),
        Ok(InstallStep::Done(TY)),
    ]);
    let mut r = renderer(host);
    r.stage(OWNER, KEY, &voice(&[1, 2])).unwrap();
    assert_eq!(r.activate(OWNER), Ok(false));
    assert_eq!(r.host.owners, [1, 1]); // the continuation names the owner too
    assert_eq!(r.active(), None);
    assert_eq!(r.activate(OWNER), Ok(true));
    assert_eq!(r.active(), Some((OWNER, KEY, TY)));
    assert_eq!(r.host.calls[1], Call::Install(None, TY, desc()));
    assert_eq!(r.host.calls[2], Call::Install(None, TY, desc()));
    assert_eq!(r.host.calls.len(), 3);
    assert_eq!(r.activate(OWNER), Ok(true));
    assert_eq!(r.host.calls.len(), 3);
}

#[test]
fn a_busy_host_is_asked_again_with_the_payload_next_pass() {
    let section = voice(&[1, 2]);
    let mut host = FakeHost::default();
    host.installs.extend([
        Ok(InstallStep::Loading(0)),
        Ok(InstallStep::Loading(0)),
        Ok(InstallStep::Loading(TY)),
        Ok(InstallStep::Loading(0)),
        Ok(InstallStep::Done(TY)),
    ]);
    let mut r = renderer(host);
    r.stage(OWNER, KEY, &section).unwrap();
    assert_eq!(r.activate(OWNER), Ok(false));
    assert_eq!(r.activate(OWNER), Ok(false));
    // the first accepted call held the type: the rest is by type
    assert_eq!(r.activate(OWNER), Ok(false));
    assert_eq!(r.activate(OWNER), Ok(true));
    let first = Call::Install(Some(section), 0, desc());
    assert_eq!(
        r.host.calls[..2],
        [first, Call::Install(Some(voice(&[1, 2])), 0, desc())]
    );
    assert_eq!(
        r.host.calls[2],
        Call::Install(Some(voice(&[1, 2])), 0, desc())
    );
    assert_eq!(r.host.calls[3], Call::Install(None, TY, desc()));
    assert_eq!(r.host.calls[4], Call::Install(None, TY, desc()));
}

#[test]
fn an_install_done_at_stage_is_exposed_by_activate() {
    let mut host = FakeHost::default();
    host.installs.push_back(Ok(InstallStep::Done(TY)));
    let mut r = renderer(host);
    r.stage(OWNER, KEY, &voice(&[1, 2])).unwrap();
    assert_eq!(r.active(), None);
    assert_eq!(r.activate(OWNER), Ok(true));
    assert_eq!(r.host.calls.len(), 1);
    assert_eq!(r.active(), Some((OWNER, KEY, TY)));
}

#[test]
fn an_install_error_ends_the_load_and_needs_no_retire() {
    let mut host = FakeHost::default();
    host.installs.push_back(Err(E_NOMEM));
    let mut r = renderer(host);
    assert_eq!(r.stage(OWNER, KEY, &voice(&[1, 2])), Err(E_NOMEM));
    assert_eq!(r.retire(OWNER), Ok(true));

    let mut host = FakeHost::default();
    host.installs
        .extend([Ok(InstallStep::Loading(TY)), Err(E_NOMEM)]);
    let mut r = renderer(host);
    r.stage(OWNER, KEY, &voice(&[1, 2])).unwrap();
    assert_eq!(r.activate(OWNER), Err(E_NOMEM));
    assert_eq!(r.activate(OWNER), Err(E_NOMEM));
    assert_eq!(r.active(), None);
    assert_eq!(r.retire(OWNER), Ok(true));
    assert_eq!(r.host.calls.len(), 2);
    r.host.installs.push_back(Ok(InstallStep::Loading(TY)));
    assert_eq!(r.stage(OTHER, KEY, &voice(&[3, 4])), Ok(()));
}

#[test]
fn a_section_the_host_cannot_take_is_refused_before_any_call() {
    let r = renderer(FakeHost::default());
    assert_eq!(r.check(HEADER_BYTES), Err(E_DSP_FORMAT));
    assert_eq!(r.check(HEADER_BYTES + 3), Err(E_DSP_FORMAT));
    assert_eq!(r.check(HEADER_BYTES + 18), Err(E_DSP_FORMAT));
    assert_eq!(r.check(HEADER_BYTES + 16), Ok(()));
    let mut r = r;
    assert_eq!(r.stage(OWNER, KEY, &voice(&[1])), Err(E_DSP_FORMAT));
    assert!(r.host.calls.is_empty());
}

#[test]
fn select_binds_the_host_track_below_the_lane_number_and_deselect_binds_type_zero() {
    let mut r = active(&[Ok(InstallStep::Done(TY))]);
    assert_eq!(r.select(TY + 1, 2), Err(E_NOT_FOUND));
    assert_eq!(r.select(TY, 9), Err(E_RANGE));
    assert_eq!(r.select(TY, 2), Ok(()));
    assert_eq!(r.select(TY, 3), Err(E_BUSY));
    assert!(r.affects_track(2));
    assert!(!r.owns_track(2));
    r.host.binds.push_back(Ok(Step::Loading));
    r.advance_lane();
    assert!(!r.owns_track(2));
    r.advance_lane();
    assert!(r.owns_track(2));
    assert_eq!(r.host.calls, [Call::Bind(1, TY), Call::Bind(1, TY)]);

    r.host.calls.clear();
    r.select(TY, 0).unwrap();
    r.advance_lane();
    assert!(!r.owns_track(2));
    assert_eq!(r.host.calls, [Call::Bind(1, 0)]);

    // a refused bind leaves the lane as it was
    r.select(TY, 4).unwrap();
    r.host.binds.push_back(Err(E_RANGE));
    r.advance_lane();
    assert!(!r.owns_track(4));
    assert_eq!(r.select(TY, 4), Ok(()));
}

#[test]
fn moving_the_lane_releases_the_old_track_first() {
    let mut r = active(&[Ok(InstallStep::Done(TY))]);
    r.select(TY, 2).unwrap();
    r.advance_lane();
    r.host.calls.clear();
    r.select(TY, 5).unwrap();
    r.advance_lane();
    assert_eq!(r.host.calls, [Call::Bind(1, 0), Call::Bind(4, TY)]);
    assert!(r.owns_track(5) && !r.owns_track(2));
}

#[test]
fn retire_answers_loading_until_the_host_is_done() {
    let mut r = active(&[Ok(InstallStep::Done(TY))]);
    r.host
        .retires
        .extend([Ok(Step::Loading), Ok(Step::Loading)]);
    assert_eq!(r.retire(OTHER), Ok(true));
    assert_eq!(r.retire(OWNER), Ok(false));
    assert_eq!(r.active(), None);
    assert_eq!(r.stage(OTHER, KEY, &voice(&[3, 4])), Err(E_BUSY));
    assert_eq!(r.retire(OWNER), Ok(false));
    assert_eq!(r.retire(OWNER), Ok(true));
    assert_eq!(
        r.host.calls,
        [Call::Retire(TY), Call::Retire(TY), Call::Retire(TY)]
    );
    r.host.installs.push_back(Ok(InstallStep::Loading(TY)));
    assert_eq!(r.stage(OTHER, KEY, &voice(&[3, 4])), Ok(()));
}

#[test]
fn retire_cancels_an_unfinished_install_and_drops_an_unsent_lane_change() {
    let mut host = FakeHost::default();
    host.installs.push_back(Ok(InstallStep::Loading(TY)));
    let mut r = renderer(host);
    r.stage(OWNER, KEY, &voice(&[1, 2])).unwrap();
    assert_eq!(r.retire(OWNER), Ok(true));
    assert_eq!(r.host.calls.len(), 2);
    assert_eq!(r.host.calls[1], Call::Retire(TY));

    let mut r = active(&[Ok(InstallStep::Done(TY))]);
    r.select(TY, 2).unwrap();
    assert_eq!(r.retire(OWNER), Ok(true));
    assert_eq!(r.host.calls, [Call::Retire(TY)]);
}

#[test]
fn a_retire_error_is_reported_and_the_claim_kept() {
    let mut r = active(&[Ok(InstallStep::Done(TY))]);
    r.host.retires.push_back(Err(E_NOT_FOUND));
    assert_eq!(r.retire(OWNER), Err(E_NOT_FOUND));
    assert_eq!(r.stage(OTHER, KEY, &voice(&[3, 4])), Err(E_BUSY));
}
