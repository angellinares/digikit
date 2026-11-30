use super::*;
use crate::memory::fake_source::{FakeSource, Ram};
use crate::memory::guarded_block::{BASE_OFFSET, GUARD, LEN_OFFSET};
use core::mem::offset_of;
use crate::test_lock::LOCK;
use dkrt_abi::mem::write32;
use std::sync::MutexGuard;

const BASE: u32 = 0x4000_0000;
const ARENA_SPAN: u32 = GuardedBlock::span(ARENA_BYTES as u32);

/// The claims write the boot info's package length (a view of what the memory holds): the tests that claim take the runtime's test lock.
fn lock() -> MutexGuard<'static, ()> {
    LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

fn published() -> u32 {
    unsafe { crate::boot::info().package_block_bytes }
}

fn ram() -> Ram {
    Ram::at(BASE, 1 << 20)
}

/// The arena's span at the start of `ram`, the package's `need` (rounded) after it: what a heap would give for each claim.
fn spans(ram: &Ram, package: u32) -> FakeSource {
    FakeSource::giving_in_turn(std::vec![
        Some(Span { base: ram.base, len: ARENA_SPAN }),
        Some(Span { base: ram.base.add(ARENA_SPAN), len: GuardedBlock::span(package) }),
    ])
}

/// A memory with both blocks claimed: the arena, and a package block for a need of 1000 bytes (1008 rounded).
unsafe fn claimed(ram: &Ram) -> RuntimeMemory<FakeSource> {
    let mut memory = RuntimeMemory::new(spans(ram, 1008));
    memory.claim_arena().expect("the arena");
    memory.claim_package(1000).expect("the package block");
    memory
}

#[test]
fn the_arena_is_claimed_at_the_boot_alone_from_its_span_with_guards() {
    let _lock = lock();
    let ram = ram();
    ram.with(|| unsafe {
        let mut memory = RuntimeMemory::new(spans(&ram, 1008));
        memory.claim_arena().expect("the arena block");
        assert_eq!(memory.source.asked, [ARENA_SPAN], "one request: the arena and its guards");
        let (arena, len) = memory.arena();
        assert_eq!((arena.get(), len as usize), (BASE + GUARD, ARENA_BYTES));
        assert_eq!(memory.package(), (DevAddr::NULL, 0), "the package block waits for the package's need");
        assert!(memory.package_block().is_none());
        assert_eq!(memory.check_guards(), Ok(()));
    });
}

/// The arena's claim publishes which kind of source the memory has (`DkrtBootInfo.memory_on_heap`), the one word the capacity report's HEAP row reads.
#[test]
fn the_arena_claim_publishes_whether_the_source_is_the_firmware_heap() {
    let _lock = lock();
    let ram = ram();
    let on_heap = || unsafe { crate::boot::info().memory_on_heap };
    ram.with(|| unsafe {
        let mut heap = RuntimeMemory::new(spans(&ram, 1008).as_heap());
        heap.claim_arena().expect("the arena block");
        assert_eq!(on_heap(), 1, "a heap source");
        heap.release(spans(&ram, 1008));
        assert_eq!(on_heap(), 0);
        let mut fixed = RuntimeMemory::new(spans(&ram, 1008));
        fixed.claim_arena().expect("the arena block");
        assert_eq!(on_heap(), 0, "a static source");
        // a heap that refuses the claim publishes nothing: the memory is not on the heap
        let mut refused = RuntimeMemory::new(FakeSource::giving(None).as_heap());
        assert!(refused.claim_arena().is_err());
        assert_eq!(on_heap(), 0, "a refused claim");
    });
}

#[test]
fn the_package_block_is_sized_from_the_need_rounded_to_16_and_lies_between_its_own_guards() {
    let _lock = lock();
    let ram = ram();
    ram.with(|| unsafe {
        let mut memory = RuntimeMemory::new(spans(&ram, 1008));
        memory.claim_arena().unwrap();
        let block = *memory.claim_package(1000).expect("the package block");
        assert_eq!(memory.source.asked, [ARENA_SPAN, GuardedBlock::span(1008)], "the need rounded up to 16, with its guards");
        assert_eq!((block.base().get(), block.len()), (BASE + ARENA_SPAN + GUARD, 1008));
        assert_eq!(memory.package_block().copied(), Some(block));
        assert_eq!(memory.check_guards(), Ok(()));
    });
}

#[test]
fn the_claims_name_their_block_to_the_source() {
    let _lock = lock();
    let ram = ram();
    ram.with(|| unsafe {
        let mut memory = RuntimeMemory::new(FakeSource::spanning(ram.base, Some(ARENA_SPAN)));
        // each claim says which block it is for, so a source need not rely on the order of the claims
        memory.claim_arena().unwrap();
        memory.claim_package(16).unwrap();
        assert_eq!(memory.source.asked_for, [Block::Arena, Block::Package]);
        // a package block is never claimed beside a missing arena, and the source is not asked
        let mut none = RuntimeMemory::new(FakeSource::spanning(ram.base, Some(ARENA_SPAN)));
        assert_eq!(none.claim_package(16).map(|b| b.len()), Err(MemoryRefusal::NoArena));
        assert!(none.source.asked.is_empty());
    });
}

#[test]
fn the_package_length_is_published_by_its_claim_alone_and_a_refusal_publishes_nothing() {
    let _lock = lock();
    let ram = ram();
    ram.with(|| unsafe {
        crate::boot::info().package_block_bytes = 0;
        let mut memory = RuntimeMemory::new(spans(&ram, 1008));
        memory.claim_arena().unwrap();
        assert_eq!(published(), 0, "the arena's claim does not set the package length");
        memory.claim_package(1000).unwrap();
        assert_eq!(published(), 1008, "the boot info holds the length the cell holds");
        assert_eq!(published(), memory.package().1);
        memory.release(FakeSource::giving(None));
        assert_eq!(published(), 0, "a memory given back has no package");
        let mut refused = RuntimeMemory::new(FakeSource::giving_in_turn(std::vec![Some(Span { base: ram.base, len: ARENA_SPAN }), None]));
        refused.claim_arena().unwrap();
        assert!(refused.claim_package(1000).is_err());
        assert_eq!(published(), 0);
    });
}

#[test]
fn a_source_that_gives_a_longer_span_gives_a_longer_block() {
    let _lock = lock();
    // a reserve's package block is its fixed span, whatever the need was
    let ram = ram();
    ram.with(|| unsafe {
        let mut memory = RuntimeMemory::new(FakeSource::giving_in_turn(std::vec![
            Some(Span { base: ram.base, len: ARENA_SPAN }),
            Some(Span { base: ram.base.add(ARENA_SPAN), len: GuardedBlock::span(4096) }),
        ]));
        memory.claim_arena().unwrap();
        assert_eq!(memory.claim_package(100).map(|b| b.len()), Ok(4096));
    });
}

#[test]
fn a_refused_package_claim_leaves_the_package_block_empty_and_the_arena_whole() {
    let _lock = lock();
    let ram = ram();
    ram.with(|| unsafe {
        let arena = Some(Span { base: ram.base, len: ARENA_SPAN });
        let after = ram.base.add(ARENA_SPAN);
        for (name, answer, refusal) in [
            ("none", None, MemoryRefusal::NoBlock),
            ("short", Some(Span { base: after, len: 64 }), MemoryRefusal::UnfitBlock),
            ("null", Some(Span { base: DevAddr::NULL, len: 1 << 16 }), MemoryRefusal::UnfitBlock),
            ("misaligned", Some(Span { base: after.add(8), len: 1 << 16 }), MemoryRefusal::UnfitBlock),
        ] {
            let mut memory = RuntimeMemory::new(FakeSource::giving_in_turn(std::vec![arena, answer]));
            memory.claim_arena().unwrap();
            let kept = memory.arena();
            assert_eq!(memory.claim_package(4096).map(|b| b.len()), Err(refusal), "{name}");
            assert_eq!(memory.package(), (DevAddr::NULL, 0), "{name}");
            assert_eq!(memory.arena(), kept, "{name}");
            assert_eq!(memory.check_guards(), Ok(()), "{name}");
        }
    });
}

#[test]
fn a_source_with_no_arena_block_or_an_unfit_one_leaves_the_arena_empty_and_may_be_asked_again() {
    let _lock = lock();
    let ram = ram();
    for (name, block) in [
        ("none", None),
        ("short", Some(Span { base: ram.base, len: ARENA_SPAN - 16 })),
        ("null", Some(Span { base: DevAddr::NULL, len: ARENA_SPAN })),
        ("misaligned", Some(Span { base: ram.base.add(8), len: ARENA_SPAN })),
    ] {
        let mut memory = RuntimeMemory::new(FakeSource::giving(block));
        assert!(unsafe { memory.claim_arena() }.is_err(), "{name}");
        assert_eq!(memory.arena(), (DevAddr::NULL, 0), "{name}");
        assert!(memory.source.asked.iter().all(|n| *n > 0), "a request is never for 0 bytes");
    }
    // nothing was kept, so a source that has the block is asked again
    let mut memory = RuntimeMemory::new(FakeSource::giving(None));
    assert!(unsafe { memory.claim_arena() }.is_err());
    memory.choose_source(FakeSource::giving(Some(Span { base: ram.base, len: ARENA_SPAN })));
    ram.with(|| assert_eq!(unsafe { memory.claim_arena() }, Ok(())));
}

#[test]
fn each_block_is_claimed_once_and_a_second_claim_does_not_ask_the_source() {
    let _lock = lock();
    let ram = ram();
    ram.with(|| unsafe {
        let mut memory = claimed(&ram);
        let (arena, package) = (memory.arena(), memory.package());
        let asked = memory.source.asked.len();
        assert_eq!(memory.claim_arena(), Err(MemoryRefusal::AlreadyClaimed));
        assert_eq!(memory.claim_package(16).map(|b| b.len()), Err(MemoryRefusal::AlreadyClaimed));
        assert_eq!(memory.source.asked.len(), asked, "the source is not asked again");
        assert_eq!((memory.arena(), memory.package()), (arena, package));
        // the source of a claimed memory stays
        memory.choose_source(FakeSource::giving(None));
        assert_eq!(memory.source.asked.len(), asked);
    });
}

#[test]
fn a_write_past_either_end_of_either_block_is_named_by_the_guard_check() {
    let _lock = lock();
    let ram = ram();
    ram.with(|| unsafe {
        let package = BASE + ARENA_SPAN + GUARD;
        // (the device address of the stray word, what the check names)
        let cases = [
            (BASE + GUARD - 4, MemoryRefusal::ArenaUnderrun),
            (BASE + GUARD + ARENA_BYTES as u32, MemoryRefusal::ArenaOverrun),
            (package - 4, MemoryRefusal::PackageUnderrun),
            (package + 1008, MemoryRefusal::PackageOverrun),
        ];
        for (stray, named) in cases {
            let mut memory = claimed(&ram);
            assert_eq!(memory.check_guards(), Ok(()), "{named:?}: whole after the claim");
            write32(DevAddr::new(stray), 0x1234_5678);
            assert_eq!(memory.check_guards(), Err(named));
            assert_eq!(memory.broken(), named.code(), "the cell keeps what was found first");
        }
    });
}

#[test]
fn a_failed_guard_check_moves_the_memory_to_damaged_and_it_stays_there() {
    let _lock = lock();
    let ram = ram();
    ram.with(|| unsafe {
        let mut memory = claimed(&ram);
        assert_eq!(memory.state(), MemoryState::Sound, "sound after the claim");
        memory.check_guards().unwrap();
        assert_eq!(memory.state(), MemoryState::Sound, "an intact check changes nothing");
        write32(DevAddr::new(BASE + GUARD + ARENA_BYTES as u32), 0x1234_5678);
        assert!(memory.check_guards().is_err());
        assert_eq!(memory.state(), MemoryState::Damaged(MemoryRefusal::ArenaOverrun.code()));
        // the guard written whole again does not heal it: only a restart clears the state
        memory.arena.seal();
        assert_eq!(memory.check_guards(), Ok(()));
        assert_eq!(memory.state(), MemoryState::Damaged(MemoryRefusal::ArenaOverrun.code()), "the first broken guard is kept");
    });
}

#[test]
fn writes_inside_the_blocks_leave_the_guards_whole() {
    let _lock = lock();
    let ram = ram();
    ram.with(|| unsafe {
        let mut memory = claimed(&ram);
        for (at, len) in [memory.arena(), memory.package()] {
            core::ptr::write_bytes(at.ptr::<u8>(), 0xff, len as usize);
        }
        assert_eq!(memory.check_guards(), Ok(()));
        assert_eq!(memory.broken(), 0);
    });
}

/// Host tools read the cell by symbol and offset (`pk_dkrt.py`, `synth.ts`): the layout is their contract, the one description `runtime/core/memory.toml` that they read too.
#[test]
fn the_cell_and_the_guard_lie_where_the_shared_layout_says() {
    let _lock = lock();
    let layout: toml::Table = include_str!("../../../../../memory.toml").parse().expect("memory.toml parses");
    let word = |v: &toml::Value| v.as_integer().expect("an integer") as usize;
    let cell = layout["cell"].as_table().expect("a [cell] table");
    assert_eq!(GUARD as usize, word(&layout["guard_bytes"]));
    type Memory = RuntimeMemory<FakeSource>;
    let offsets = [
        (offset_of!(Memory, arena) + BASE_OFFSET, "arena_base"),
        (offset_of!(Memory, arena) + LEN_OFFSET, "arena_len"),
        (offset_of!(Memory, package) + BASE_OFFSET, "package_base"),
        (offset_of!(Memory, package) + LEN_OFFSET, "package_len"),
        (offset_of!(Memory, broken), "broken"),
        // the cell is the words the tools read: the source follows them
        (offset_of!(Memory, broken) + 4, "bytes"),
    ];
    for (found, name) in offsets {
        assert_eq!(found, word(&cell[name]), "{name}");
    }
    assert!(offset_of!(Memory, source) >= word(&cell["bytes"]), "the source lies after the cell's words");
}
