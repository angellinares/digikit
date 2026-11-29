use super::*;
use crate::memory::fake_source::{FakeSource, Ram};
use crate::memory::guarded_block::{BASE_OFFSET, GUARD, LEN_OFFSET};
use crate::memory::source::Block;
use core::mem::offset_of;
use dkrt_abi::mem::write32;

const BASE: u32 = 0x4000_0000;

fn ram() -> Ram {
    Ram::at(BASE, CLAIM_BYTES)
}

#[test]
fn a_claim_carves_the_arena_and_the_package_block_out_of_one_block_and_asks_once() {
    let ram = ram();
    ram.with(|| unsafe {
        let mut memory = RuntimeMemory::unclaimed();
        let mut source = FakeSource::giving(Some(ram.block()));
        memory.claim(&mut source).expect("a whole block is claimed");
        assert_eq!(source.asked, [CLAIM_BYTES], "one request, for the arena, the package block and their guards");
        let ((arena, arena_len), (package, package_len)) = (memory.arena(), memory.package());
        assert_eq!((arena_len as usize, package_len as usize), (ARENA_BYTES, PACKAGE_BYTES));
        assert_eq!((arena.get(), package.get()), (BASE + GUARD, BASE + 3 * GUARD + ARENA_BYTES as u32), "each block is behind its head guard, the package after the arena's tail guard");
        assert!(arena.get() & 15 == 0 && package.get() & 15 == 0, "16-byte aligned");
        assert!(package.get() + package_len + GUARD <= BASE + CLAIM_BYTES, "inside the claimed block");
        assert_eq!(memory.check_guards(), Ok(()));
    });
}

#[test]
fn a_source_with_no_block_leaves_both_blocks_empty() {
    let mut memory = RuntimeMemory::unclaimed();
    let mut source = FakeSource::giving(None);
    assert_eq!(unsafe { memory.claim(&mut source) }, Err(MemoryRefusal::NoBlock));
    assert_eq!(source.asked.len(), 1);
    assert!(source.asked.iter().all(|n| *n > 0), "a request is never for 0 bytes");
    assert_eq!((memory.arena(), memory.package()), ((DevAddr::NULL, 0), (DevAddr::NULL, 0)));
    // the claim did not happen, so it may be tried again
    let ram = ram();
    ram.with(|| unsafe { assert_eq!(memory.claim(&mut FakeSource::giving(Some(ram.block()))), Ok(())) });
}

#[test]
fn a_block_that_is_short_null_or_misaligned_is_refused_and_not_kept() {
    let ram = ram();
    for (name, block) in [
        ("short", Block { base: ram.base, len: CLAIM_BYTES - 16 }),
        ("null", Block { base: DevAddr::NULL, len: CLAIM_BYTES }),
        ("misaligned", Block { base: ram.base.add(8), len: CLAIM_BYTES }),
    ] {
        let mut memory = RuntimeMemory::unclaimed();
        assert_eq!(unsafe { memory.claim(&mut FakeSource::giving(Some(block))) }, Err(MemoryRefusal::UnfitBlock), "{name}");
        assert_eq!(memory.arena(), (DevAddr::NULL, 0), "{name}");
    }
}

#[test]
fn a_second_claim_is_refused_and_the_first_blocks_stay() {
    let ram = ram();
    ram.with(|| unsafe {
        let mut memory = RuntimeMemory::unclaimed();
        memory.claim(&mut FakeSource::giving(Some(ram.block()))).unwrap();
        let (arena, package) = (memory.arena(), memory.package());
        let mut other = FakeSource::giving(Some(ram.block()));
        assert_eq!(memory.claim(&mut other), Err(MemoryRefusal::AlreadyClaimed));
        assert!(other.asked.is_empty(), "the source is not asked again");
        assert_eq!((memory.arena(), memory.package()), (arena, package));
    });
}

#[test]
fn a_write_past_either_end_of_either_block_is_named_by_the_guard_check() {
    let ram = ram();
    ram.with(|| unsafe {
        // (the device address of the stray word, what the check names)
        let cases = [
            (BASE + GUARD - 4, MemoryRefusal::ArenaUnderrun),
            (BASE + GUARD + ARENA_BYTES as u32, MemoryRefusal::ArenaOverrun),
            (BASE + 3 * GUARD + ARENA_BYTES as u32 - 4, MemoryRefusal::PackageUnderrun),
            (BASE + 3 * GUARD + (ARENA_BYTES + PACKAGE_BYTES) as u32, MemoryRefusal::PackageOverrun),
        ];
        for (stray, named) in cases {
            let mut memory = RuntimeMemory::unclaimed();
            memory.claim(&mut FakeSource::giving(Some(ram.block()))).unwrap();
            assert_eq!(memory.check_guards(), Ok(()), "{named:?}: whole after the claim");
            write32(DevAddr::new(stray), 0x1234_5678);
            assert_eq!(memory.check_guards(), Err(named));
            assert_eq!(memory.broken(), named.code(), "the cell keeps what was found first");
        }
    });
}

#[test]
fn a_failed_guard_check_moves_the_memory_to_damaged_and_it_stays_there() {
    let ram = ram();
    ram.with(|| unsafe {
        let mut memory = RuntimeMemory::unclaimed();
        memory.claim(&mut FakeSource::giving(Some(ram.block()))).unwrap();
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
    let ram = ram();
    ram.with(|| unsafe {
        let mut memory = RuntimeMemory::unclaimed();
        memory.claim(&mut FakeSource::giving(Some(ram.block()))).unwrap();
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
    let layout: toml::Table = include_str!("../../../../../memory.toml").parse().expect("memory.toml parses");
    let word = |v: &toml::Value| v.as_integer().expect("an integer") as usize;
    let cell = layout["cell"].as_table().expect("a [cell] table");
    assert_eq!(GUARD as usize, word(&layout["guard_bytes"]));
    let offsets = [
        (offset_of!(RuntimeMemory, arena) + BASE_OFFSET, "arena_base"),
        (offset_of!(RuntimeMemory, arena) + LEN_OFFSET, "arena_len"),
        (offset_of!(RuntimeMemory, package) + BASE_OFFSET, "package_base"),
        (offset_of!(RuntimeMemory, package) + LEN_OFFSET, "package_len"),
        (offset_of!(RuntimeMemory, broken), "broken"),
        (core::mem::size_of::<RuntimeMemory>(), "bytes"),
    ];
    for (found, name) in offsets {
        assert_eq!(found, word(&cell[name]), "{name}");
    }
}
