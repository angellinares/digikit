use super::*;
use dkrt_sdk::voice_host::{InstallStep, RANGES};
use dkrt_sdk::E_NOT_FOUND;
use dkrt_test_support::FakeCore;
use std::collections::VecDeque;
use std::sync::Mutex;

#[derive(Debug, PartialEq, Eq)]
enum Call {
    /// The payload bytes (None: a continuation) and the machine type.
    Install(Option<std::vec::Vec<u8>>, u32),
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
    retires: VecDeque<Result<Step<()>, Status>>,
}

impl Host for FakeHost {
    fn payload_bytes_max(&self) -> u32 {
        HEADER_BYTES as u32 + 16
    }
    fn install(
        &mut self,
        payload: Option<&[u8]>,
        spec: &Spec,
        ty: u32,
    ) -> Result<InstallStep, Status> {
        self.owners.push(spec.owner);
        self.ranges.push(spec.ranges);
        self.calls
            .push(Call::Install(payload.map(<[u8]>::to_vec), ty));
        self.installs.pop_front().expect("an install reply")
    }
    fn retire(&mut self, ty: u32) -> Result<Step<()>, Status> {
        self.calls.push(Call::Retire(ty));
        self.retires.pop_front().unwrap_or(Ok(Step::Done(())))
    }
}

const OWNER: ConsumerId = ConsumerId::new(1);
const OTHER: ConsumerId = ConsumerId::new(2);
const KEY: u32 = 10;
/// The machine types of the first two machines: run-time types as the firmware's tables hold them.
const TY: u32 = 64;
const TY2: u32 = TY + 1;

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

fn voices_of(host: FakeHost) -> PeerVoices<FakeHost> {
    PeerVoices::new(host)
}

/// A table with `OWNER` active for `TY`.
fn active(installs: &[Result<InstallStep, Status>]) -> PeerVoices<FakeHost> {
    let mut host = FakeHost::default();
    host.installs.extend(installs.iter().copied());
    let mut v = voices_of(host);
    v.stage(OWNER, KEY, TY, &voice(&[1, 2, 3, 4])).unwrap();
    while v.activate(OWNER) == Ok(false) {}
    assert_eq!(v.active_type(OWNER), Some(TY));
    v.host_mut().calls.clear();
    v
}

#[test]
fn stage_makes_the_first_install_call_with_the_whole_section_for_the_machine_type() {
    let section = voice(&[1, 2, 3, 4]);
    let mut host = FakeHost::default();
    host.installs
        .extend([Ok(InstallStep::Loading(TY)), Ok(InstallStep::Loading(TY2))]);
    let mut v = voices_of(host);
    v.stage(OWNER, KEY, TY, &section).unwrap();
    assert_eq!(
        v.host_mut().calls,
        [Call::Install(Some(section.clone()), TY)]
    );
    assert_eq!(v.host_mut().owners, [u32::from(OWNER.get())]);
    // the voice host refuses a range outside 0..=0xffff (voice_host.c), so no install may carry one
    assert!(v.host_mut().ranges[0]
        .iter()
        .all(|&(min, max)| 0 <= min && min <= max && max <= 0xffff));
    // the host has not finished the first: the next module stages, and a module holds one voice
    assert_eq!(v.stage(OTHER, KEY, TY2, &section), Ok(()));
    assert_eq!(v.stage(OWNER, KEY, TY2, &section), Err(E_BUSY));
    assert_eq!(v.active_type(OWNER), None);
}

#[test]
fn activation_continues_by_type_without_a_payload_until_done() {
    let mut host = FakeHost::default();
    host.installs.extend([
        Ok(InstallStep::Loading(TY)),
        Ok(InstallStep::Loading(TY)),
        Ok(InstallStep::Done(TY)),
    ]);
    let mut v = voices_of(host);
    v.stage(OWNER, KEY, TY, &voice(&[1, 2])).unwrap();
    assert_eq!(v.activate(OWNER), Ok(false));
    assert_eq!(v.host_mut().owners, [1, 1]); // the continuation names the owner too
    assert_eq!(v.active_type(OWNER), None);
    assert_eq!(v.activate(OWNER), Ok(true));
    assert_eq!(v.active_type(OWNER), Some(TY));
    assert_eq!(v.host_mut().calls[1], Call::Install(None, TY));
    assert_eq!(v.host_mut().calls[2], Call::Install(None, TY));
    assert_eq!(v.host_mut().calls.len(), 3);
    assert_eq!(v.activate(OWNER), Ok(true));
    assert_eq!(v.host_mut().calls.len(), 3);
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
    let mut v = voices_of(host);
    v.stage(OWNER, KEY, TY, &section).unwrap();
    // until the host takes it the payload is kept; another module stages behind it with its own copy
    assert_eq!(v.stage(OTHER, KEY, TY2, &section), Ok(()));
    assert_eq!(v.activate(OWNER), Ok(false));
    assert_eq!(v.activate(OWNER), Ok(false));
    // the first accepted call held the type: the rest is by type
    assert_eq!(v.activate(OWNER), Ok(false));
    assert_eq!(v.activate(OWNER), Ok(true));
    let first = Call::Install(Some(section.clone()), TY);
    assert_eq!(
        v.host_mut().calls[..2],
        [first, Call::Install(Some(section.clone()), TY)]
    );
    assert_eq!(v.host_mut().calls[2], Call::Install(Some(section), TY));
    assert_eq!(v.host_mut().calls[3], Call::Install(None, TY));
    assert_eq!(v.host_mut().calls[4], Call::Install(None, TY));
}

#[test]
fn an_install_done_at_stage_is_exposed_by_activate() {
    let mut host = FakeHost::default();
    host.installs.push_back(Ok(InstallStep::Done(TY)));
    let mut v = voices_of(host);
    v.stage(OWNER, KEY, TY, &voice(&[1, 2])).unwrap();
    assert_eq!(v.active_type(OWNER), None);
    assert_eq!(v.activate(OWNER), Ok(true));
    assert_eq!(v.host_mut().calls.len(), 1);
    assert_eq!(v.active_type(OWNER), Some(TY));
}

#[test]
fn a_host_that_answers_another_type_breaks_the_contract() {
    let mut host = FakeHost::default();
    host.installs.push_back(Ok(InstallStep::Done(TY2)));
    let mut v = voices_of(host);
    assert_eq!(
        v.stage(OWNER, KEY, TY, &voice(&[1, 2])),
        Err(dkrt_sdk::E_CONTRACT)
    );
    assert_eq!(v.retire(OWNER), Ok(true));
}

#[test]
fn an_install_error_ends_the_load_and_needs_no_retire() {
    let mut host = FakeHost::default();
    host.installs.push_back(Err(dkrt_sdk::E_NOMEM));
    let mut v = voices_of(host);
    assert_eq!(
        v.stage(OWNER, KEY, TY, &voice(&[1, 2])),
        Err(dkrt_sdk::E_NOMEM)
    );
    assert_eq!(v.retire(OWNER), Ok(true));

    let mut host = FakeHost::default();
    host.installs
        .extend([Ok(InstallStep::Loading(TY)), Err(dkrt_sdk::E_NOMEM)]);
    let mut v = voices_of(host);
    v.stage(OWNER, KEY, TY, &voice(&[1, 2])).unwrap();
    assert_eq!(v.activate(OWNER), Err(dkrt_sdk::E_NOMEM));
    assert_eq!(v.activate(OWNER), Err(dkrt_sdk::E_NOMEM));
    assert_eq!(v.active_type(OWNER), None);
    assert_eq!(v.retire(OWNER), Ok(true));
    assert_eq!(v.host_mut().calls.len(), 2); // the host holds no type after its error: no retire call
    v.host_mut()
        .installs
        .push_back(Ok(InstallStep::Loading(TY)));
    assert_eq!(v.stage(OTHER, KEY, TY, &voice(&[3, 4])), Ok(()));
}

#[test]
fn a_section_the_host_cannot_take_is_refused_before_any_call() {
    let v = voices_of(FakeHost::default());
    assert_eq!(v.check(HEADER_BYTES), Err(E_DSP_FORMAT));
    assert_eq!(v.check(HEADER_BYTES + 3), Err(E_DSP_FORMAT));
    assert_eq!(v.check(HEADER_BYTES + 18), Err(E_DSP_FORMAT));
    assert_eq!(v.check(HEADER_BYTES + 16), Ok(()));
    let mut v = v;
    assert_eq!(v.stage(OWNER, KEY, TY, &voice(&[1])), Err(E_DSP_FORMAT));
    assert!(v.host_mut().calls.is_empty());
}

#[test]
fn several_machine_types_are_installed_at_once_each_for_its_own_type() {
    let mut host = FakeHost::default();
    host.installs
        .extend([Ok(InstallStep::Done(TY)), Ok(InstallStep::Done(TY2))]);
    let mut v = voices_of(host);
    v.stage(OWNER, KEY, TY, &voice(&[1, 2])).unwrap();
    assert_eq!(v.activate(OWNER), Ok(true));
    v.stage(OTHER, KEY + 1, TY2, &voice(&[3, 4])).unwrap();
    assert_eq!(v.activate(OTHER), Ok(true));
    assert_eq!(v.active_type(OWNER), Some(TY));
    assert_eq!(v.active_type(OTHER), Some(TY2));
    assert_eq!(
        v.host_mut().calls,
        [
            Call::Install(Some(voice(&[1, 2])), TY),
            Call::Install(Some(voice(&[3, 4])), TY2)
        ]
    );
    assert_eq!(v.host_mut().owners, [1, 2]);

    // unloading one module retires its type and leaves the other playing
    v.host_mut().calls.clear();
    assert_eq!(v.retire(OWNER), Ok(true));
    assert_eq!(v.host_mut().calls, [Call::Retire(TY)]);
    assert_eq!(v.active_type(OWNER), None);
    assert_eq!(v.active_type(OTHER), Some(TY2));
}

#[test]
fn one_voice_for_each_module_and_a_table_that_holds_a_type_for_every_machine_type() {
    let mut host = FakeHost::default();
    for n in 0..INSTALLATIONS as u32 {
        host.installs.push_back(Ok(InstallStep::Done(TY + n)));
    }
    let mut v = voices_of(host);
    for n in 0..INSTALLATIONS as u8 {
        let owner = ConsumerId::new(n + 1);
        v.stage(owner, KEY, TY + u32::from(n), &voice(&[1, 2]))
            .unwrap();
    }
    let ninth = ConsumerId::new(INSTALLATIONS as u8 + 1);
    assert_eq!(
        v.stage(ninth, KEY, TY, &voice(&[1, 2])),
        Err(dkrt_sdk::E_NOMEM)
    );
    assert_eq!(v.stage(OWNER, KEY, TY, &voice(&[1, 2])), Err(E_BUSY));
    assert_eq!(v.activate(ninth), Err(E_NOT_FOUND));
}

#[test]
fn retire_answers_loading_until_the_host_is_done() {
    let mut v = active(&[Ok(InstallStep::Done(TY))]);
    v.host_mut()
        .retires
        .extend([Ok(Step::Loading), Ok(Step::Loading)]);
    assert_eq!(v.retire(OTHER), Ok(true)); // a module with no voice has nothing to retire
    assert_eq!(v.retire(OWNER), Ok(false));
    assert_eq!(v.active_type(OWNER), None); // retiring: no type is offered
    assert_eq!(v.retire(OWNER), Ok(false));
    assert_eq!(v.retire(OWNER), Ok(true));
    assert_eq!(
        v.host_mut().calls,
        [Call::Retire(TY), Call::Retire(TY), Call::Retire(TY)]
    );
    // the machine type can be installed again, by the same or another module
    v.host_mut()
        .installs
        .push_back(Ok(InstallStep::Loading(TY)));
    assert_eq!(v.stage(OTHER, KEY, TY, &voice(&[3, 4])), Ok(()));
}

#[test]
fn retire_cancels_an_unfinished_install() {
    let mut host = FakeHost::default();
    host.installs.push_back(Ok(InstallStep::Loading(TY)));
    let mut v = voices_of(host);
    v.stage(OWNER, KEY, TY, &voice(&[1, 2])).unwrap();
    assert_eq!(v.retire(OWNER), Ok(true));
    assert_eq!(v.host_mut().calls.len(), 2);
    assert_eq!(v.host_mut().calls[1], Call::Retire(TY));

    // a payload the host never took is dropped without a call, and frees the slot for another module
    let mut host = FakeHost::default();
    host.installs.push_back(Ok(InstallStep::Loading(0)));
    let mut v = voices_of(host);
    v.stage(OWNER, KEY, TY, &voice(&[1, 2])).unwrap();
    assert_eq!(v.retire(OWNER), Ok(true));
    assert_eq!(v.host_mut().calls.len(), 1);
    v.host_mut()
        .installs
        .push_back(Ok(InstallStep::Loading(TY2)));
    assert_eq!(v.stage(OTHER, KEY, TY2, &voice(&[3, 4])), Ok(()));
}

#[test]
fn a_retire_error_is_reported_and_the_claim_kept() {
    let mut v = active(&[Ok(InstallStep::Done(TY))]);
    v.host_mut().retires.push_back(Err(E_NOT_FOUND));
    assert_eq!(v.retire(OWNER), Err(E_NOT_FOUND));
    assert_eq!(v.stage(OWNER, KEY, TY, &voice(&[3, 4])), Err(E_BUSY));
}

#[test]
fn three_modules_loading_back_to_back_are_all_staged_while_the_host_installs_the_first() {
    // boot places the modules one after another and starts each one's activation over later passes: the host still installs the first when the
    // second and third stage. The host answers Loading(0) (it holds one staging buffer) for the second; the loader fails a load on any stage error.
    let section = voice(&[1, 2]);
    let mut host = FakeHost::default();
    host.installs.extend([
        Ok(InstallStep::Loading(TY)),
        Ok(InstallStep::Loading(0)),
        Ok(InstallStep::Loading(0)),
    ]);
    let mut v = voices_of(host);
    let third = ConsumerId::new(3);
    assert_eq!(v.stage(OWNER, KEY, TY, &section), Ok(()));
    assert_eq!(v.stage(OTHER, KEY, TY2, &section), Ok(()));
    assert_eq!(v.stage(third, KEY, TY2 + 1, &section), Ok(()));
}

#[test]
fn the_host_receives_the_payloads_in_load_order() {
    let (a, b, c) = (voice(&[1, 2]), voice(&[3, 4]), voice(&[5, 6]));
    let third = ConsumerId::new(3);
    let mut host = FakeHost::default();
    host.installs.extend([
        Ok(InstallStep::Loading(0)),
        Ok(InstallStep::Done(TY)),
        Ok(InstallStep::Done(TY2)),
        Ok(InstallStep::Done(TY2 + 1)),
    ]);
    let mut v = voices_of(host);
    assert_eq!(v.stage(OWNER, KEY, TY, &a), Ok(()));
    assert_eq!(v.stage(OTHER, KEY, TY2, &b), Ok(()));
    assert_eq!(v.stage(third, KEY, TY2 + 1, &c), Ok(()));
    // the later modules wait their turn however the passes interleave: no host call before the first is taken
    assert_eq!(v.activate(third), Ok(false));
    assert_eq!(v.activate(OTHER), Ok(false));
    assert_eq!(v.host_mut().calls.len(), 1);
    assert_eq!(v.activate(OWNER), Ok(true));
    assert_eq!(v.activate(third), Ok(false));
    assert_eq!(v.activate(OTHER), Ok(true));
    assert_eq!(v.activate(third), Ok(true));
    assert_eq!(
        v.host_mut().calls,
        [
            Call::Install(Some(a.clone()), TY),
            Call::Install(Some(a), TY),
            Call::Install(Some(b), TY2),
            Call::Install(Some(c), TY2 + 1),
        ]
    );
}

#[test]
fn a_failed_retire_is_retried_and_frees_the_type_when_the_host_answers() {
    let mut v = active(&[Ok(InstallStep::Done(TY))]);
    v.host_mut().retires.push_back(Err(E_NOT_FOUND));
    assert_eq!(v.retire(OWNER), Err(E_NOT_FOUND));
    // the loader repeats the retire on later passes (processor_work, State::Dropped)
    assert_eq!(v.retire(OWNER), Ok(true));
    assert_eq!(v.active_type(OWNER), None);
}

/// The assignment table is the crate's (`DKRT_ASSIGN`): tests that seed it run one at a time.
static ASSIGNMENT: Mutex<()> = Mutex::new(());

#[test]
fn the_machine_type_is_the_one_the_assignment_gave_the_machine_being_loaded() {
    let _guard = ASSIGNMENT.lock().unwrap_or_else(|e| e.into_inner());
    let core = FakeCore::new();
    core.boot_index.set(3);
    // SAFETY: the test owns the assignment table while it holds the lock
    unsafe { crate::assign::seed_for_test(&[0x00aa_00, 0x00bb_00], 3) };
    let first = machine_type(&core, 0x00aa_00).unwrap();
    assert_ne!(first, 0);
    assert_eq!(machine_type(&core, 0x00bb_00), Ok(first + 1));
    // a key the plan did not assign has no type: nothing is installed for it
    assert_eq!(machine_type(&core, 0x00cc_00), Err(E_NOMEM));
    // another module's machine is not this module's
    core.boot_index.set(4);
    assert_eq!(machine_type(&core, 0x00aa_00), Err(E_NOMEM));
}

/// The state is about `INSTALLATIONS * PAYLOAD_BYTES` and no more (the buffers and a few words): a field that grows it past this bound is a deliberate change.
#[test]
fn the_state_is_the_payload_buffers_and_a_few_words() {
    assert!(
        core::mem::size_of::<PeerVoices<FakeHost>>() <= INSTALLATIONS * host::PAYLOAD_BYTES + 1024
    );
}

/// The firmware task's stack is a few KiB: the state (66 KiB) is made in the owner's slot and used through it, never built or moved by value (a by-value
/// build overran the stack and the TCBs behind it). A thread with a 32 KiB stack makes it in a zero filled slot on the heap, stages three voices through
/// the whole path and takes them: a by-value copy of the state would overflow that stack.
#[test]
fn making_and_using_the_state_in_its_slot_needs_no_stack_for_the_buffers() {
    let worker = std::thread::Builder::new()
        .stack_size(32 * 1024)
        .spawn(|| {
            let layout = std::alloc::Layout::new::<PeerVoices<FakeHost>>();
            // SAFETY: zero bytes are valid payload bytes; `init_in` writes the other fields
            let slot = unsafe { std::alloc::alloc_zeroed(layout) }.cast::<PeerVoices<FakeHost>>();
            let mut host = FakeHost::default();
            host.installs
                .extend([Ok(InstallStep::Done(TY)), Ok(InstallStep::Done(TY2))]);
            // SAFETY: `slot` is valid, aligned and zero filled
            let v = unsafe {
                PeerVoices::init_in(slot, host);
                &mut *slot
            };
            let section = voice(&[1, 2, 3, 4]);
            assert!(v.present());
            assert_eq!(v.stage(OWNER, KEY, TY, &section), Ok(()));
            assert_eq!(v.stage(OTHER, KEY, TY2, &section), Ok(()));
            assert_eq!(v.activate(OWNER), Ok(true));
            assert_eq!(v.activate(OTHER), Ok(true));
            assert_eq!(v.retire(OWNER), Ok(true));
            // SAFETY: allocated above with this layout; the state is not used again
            unsafe {
                core::ptr::drop_in_place(slot);
                std::alloc::dealloc(slot.cast(), layout);
            }
        })
        .unwrap();
    worker.join().unwrap();
}
