use super::*;

#[derive(Debug, PartialEq, Eq)]
enum Command {
    Write(u32, u32, std::vec::Vec<u8>),
    Install(u32, u32),
    Retire(u32),
    Select(u32, u32),
}

struct FakeTransport {
    commands: std::vec::Vec<Command>,
    blocked: bool,
    reply: Reply,
    active: u32,
}

impl FakeTransport {
    fn submit(&mut self, command: Command) -> Result<u32, Status> {
        if self.blocked {
            return Err(E_BUSY);
        }
        self.commands.push(command);
        self.reply = Reply::Pending;
        Ok(self.commands.len() as u32)
    }

    fn ack(&mut self) {
        match self.commands.last().unwrap() {
            Command::Install(generation, _) => self.active = *generation,
            Command::Retire(_) => self.active = 0,
            _ => {}
        }
        self.reply = Reply::Acknowledged;
    }
}

impl Transport for FakeTransport {
    type Ticket = u32;

    fn capacity(&self) -> usize {
        8
    }
    fn chunk_bytes(&self) -> usize {
        4
    }
    fn tracks(&self) -> u32 {
        8
    }
    fn select(&mut self, generation: u32, track: u32) -> Result<u32, Status> {
        self.submit(Command::Select(generation, track))
    }
    fn next_generation(&self) -> Result<u32, Status> {
        Ok(self.active.max(4) + 1)
    }
    fn active_generation(&self) -> Result<u32, Status> {
        Ok(self.active)
    }
    fn write(&mut self, generation: u32, offset: u32, bytes: &[u8]) -> Result<u32, Status> {
        self.submit(Command::Write(generation, offset, bytes.to_vec()))
    }
    fn install(&mut self, generation: u32, size: u32) -> Result<u32, Status> {
        self.submit(Command::Install(generation, size))
    }
    fn remove(&mut self, generation: u32) -> Result<u32, Status> {
        self.submit(Command::Retire(generation))
    }
    fn poll(&mut self, ticket: &u32) -> Reply {
        assert_eq!(*ticket as usize, self.commands.len());
        core::mem::replace(&mut self.reply, Reply::Pending)
    }
}

const OWNER: ConsumerId = ConsumerId::new(1);
const OTHER: ConsumerId = ConsumerId::new(2);
const KEY: u32 = 10;

fn renderer() -> Renderer<FakeTransport> {
    Renderer::new(FakeTransport {
        commands: std::vec::Vec::new(),
        blocked: false,
        reply: Reply::Pending,
        active: 0,
    })
}

#[test]
fn publication_copies_the_code_and_waits_for_the_peer_before_exposing_the_owner() {
    let mut renderer = renderer();
    let mut code = [1, 2, 3, 4, 5, 6];
    renderer.stage(OWNER, KEY, &code).unwrap();
    code.fill(9);
    assert_eq!(renderer.stage(OTHER, KEY, &code), Err(E_BUSY));
    assert_eq!(renderer.activate(OTHER), Err(E_NOT_FOUND));
    renderer.peer.blocked = true;
    assert_eq!(renderer.activate(OWNER), Ok(false));
    assert!(renderer.peer.commands.is_empty());
    renderer.peer.blocked = false;
    for command in [
        Command::Write(5, 0, std::vec![1, 2, 3, 4]),
        Command::Write(5, 4, std::vec![5, 6]),
        Command::Install(5, 6),
    ] {
        assert_eq!(renderer.activate(OWNER), Ok(false));
        assert_eq!(renderer.peer.commands.last(), Some(&command));
        assert_eq!(renderer.active(), None);
        let count = renderer.peer.commands.len();
        assert_eq!(renderer.activate(OWNER), Ok(false));
        assert_eq!(renderer.peer.commands.len(), count);
        renderer.peer.ack();
    }
    assert_eq!(renderer.activate(OWNER), Ok(true));
    assert_eq!(renderer.active(), Some((OWNER, KEY, 5)));
}

#[test]
fn teardown_waits_for_late_install_and_retirement_replies() {
    let mut renderer = renderer();
    renderer.stage(OWNER, KEY, &[1, 2]).unwrap();
    assert_eq!(renderer.activate(OWNER), Ok(false));
    renderer.peer.ack();
    assert_eq!(renderer.activate(OWNER), Ok(false));
    assert_eq!(renderer.peer.commands.last(), Some(&Command::Install(5, 2)));
    assert_eq!(renderer.retire(OTHER), Ok(true));
    assert_eq!(renderer.retire(OWNER), Ok(false));
    assert_eq!(renderer.stage(OTHER, KEY, &[3, 4]), Err(E_BUSY));
    renderer.peer.ack();
    assert_eq!(renderer.retire(OWNER), Ok(false));
    assert_eq!(renderer.peer.commands.last(), Some(&Command::Retire(5)));
    assert_eq!(renderer.active(), None);
    assert_eq!(renderer.retire(OWNER), Ok(false));
    renderer.peer.ack();
    assert_eq!(renderer.retire(OWNER), Ok(true));
    assert_eq!(renderer.peer.active, 0);
    assert_eq!(renderer.stage(OTHER, KEY, &[3, 4]), Ok(()));
}

#[test]
fn an_install_refusal_never_exposes_a_lane_and_releases_the_claim_on_teardown() {
    let mut renderer = renderer();
    assert_eq!(renderer.stage(OWNER, KEY, &[1]), Err(E_DSP_FORMAT));
    renderer.stage(OWNER, KEY, &[1, 2]).unwrap();
    assert_eq!(renderer.activate(OWNER), Ok(false));
    renderer.peer.ack();
    assert_eq!(renderer.activate(OWNER), Ok(false));
    renderer.peer.reply = Reply::Refused(E_DSP_FORMAT);
    assert_eq!(renderer.activate(OWNER), Err(E_DSP_FORMAT));
    assert_eq!(renderer.activate(OWNER), Err(E_DSP_FORMAT));
    assert_eq!(renderer.active(), None);
    assert_eq!(renderer.retire(OWNER), Ok(true));
    assert_eq!(renderer.peer.commands.len(), 2);
    assert_eq!(renderer.stage(OTHER, KEY, &[3, 4]), Ok(()));
}

#[test]
fn lane_changes_only_on_ack_and_a_stale_generation_cannot_claim_it() {
    let mut renderer = renderer();
    renderer.stage(OWNER, KEY, &[1, 2]).unwrap();
    for _ in 0..2 {
        assert_eq!(renderer.activate(OWNER), Ok(false));
        renderer.peer.ack();
    }
    assert_eq!(renderer.activate(OWNER), Ok(true));
    assert_eq!(renderer.select(4, 2), Err(E_NOT_FOUND));
    assert_eq!(renderer.select(5, 9), Err(E_RANGE));
    assert_eq!(renderer.select(5, 2), Ok(()));
    renderer.advance_lane();
    assert_eq!(renderer.peer.commands.last(), Some(&Command::Select(5, 2)));
    assert!(!renderer.owns_track(2));
    renderer.peer.ack();
    renderer.advance_lane();
    assert!(renderer.owns_track(2));

    renderer.select(5, 0).unwrap();
    renderer.advance_lane();
    renderer.peer.reply = Reply::Refused(E_RANGE);
    renderer.advance_lane();
    assert!(renderer.owns_track(2));
    renderer.select(5, 0).unwrap();
    renderer.advance_lane();
    renderer.peer.ack();
    renderer.advance_lane();
    assert!(!renderer.owns_track(2));
}

#[test]
fn retirement_waits_for_a_submitted_lane_change_and_ignores_an_unsent_change() {
    for submit in [false, true] {
        let mut renderer = renderer();
        renderer.stage(OWNER, KEY, &[1, 2]).unwrap();
        for _ in 0..2 {
            assert_eq!(renderer.activate(OWNER), Ok(false));
            renderer.peer.ack();
        }
        assert_eq!(renderer.activate(OWNER), Ok(true));
        renderer.select(5, 2).unwrap();
        if submit {
            renderer.advance_lane();
            assert_eq!(renderer.retire(OWNER), Ok(false));
            assert_eq!(renderer.peer.commands.last(), Some(&Command::Select(5, 2)));
            renderer.peer.ack();
        }
        assert_eq!(renderer.retire(OWNER), Ok(false));
        assert_eq!(renderer.peer.commands.last(), Some(&Command::Retire(5)));
        assert!(!renderer.owns_track(2));
        renderer.peer.ack();
        assert_eq!(renderer.retire(OWNER), Ok(true));
    }
}
