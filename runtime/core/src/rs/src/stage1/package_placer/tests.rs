use super::*;
use crate::memory::fake_source::{FakeSource, Ram};
use crate::test_lock::LOCK;
use crate::memory::{RuntimeMemory, Span};
use dkrt_sdk::syspkg::body::BodyHeader;

const BASE: u32 = 0x4000_0000;

/// The body of a package with `image` bytes of image, `bss` of bss and no relocations: its header and image, and the bytes the placer needs for it.
fn body(image: u32, bss: u32) -> (std::vec::Vec<u8>, u32) {
    let h = BodyHeader { entry: 2, image, bss, relocs: 0, align: 4 };
    let mut b = h.encode().to_vec();
    b.extend((0..image).map(|i| i as u8));
    (b, h.placed_bytes() as u32)
}

/// A memory with its arena claimed (the package block follows the arena) whose source then answers a package span after the arena's, or nothing for the package.
fn memory(ram: &Ram, package: Option<u32>) -> RuntimeMemory<FakeSource> {
    let arena = GuardedBlock::span(dkrt_sdk::ARENA_BYTES as u32);
    let package = package.map(|bytes| Span { base: ram.base.add(arena), len: GuardedBlock::span(bytes) });
    let mut memory = RuntimeMemory::new(FakeSource::giving_in_turn(std::vec![Some(Span { base: ram.base, len: arena }), package]));
    ram.with(|| unsafe { memory.claim_arena() }).expect("the arena");
    memory
}

const ARENA_SPAN: u32 = GuardedBlock::span(dkrt_sdk::ARENA_BYTES as u32);

use crate::memory::GuardedBlock;

#[test]
fn the_block_is_asked_for_from_the_need_the_header_names_and_the_body_is_placed_in_it() {
    let ram = Ram::at(BASE, 1 << 20);
    let (b, need) = body(48, 4000);
    let rounded = (need + 15) & !15;
    let _lock = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut memory = memory(&ram, Some(rounded));
    ram.with(|| unsafe {
        let mut placer = PackagePlacer::new();
        placer.begin(b.len() as u32, &b, &mut memory).expect("the memory has a block");
        assert_eq!(memory.package().1, rounded, "the block is the need rounded to 16");
        assert_eq!(placer.extent(), Some((BASE + ARENA_SPAN + 16, BASE + ARENA_SPAN + 16 + rounded)));
        placer.write(0, &b);
        assert_eq!(core::slice::from_raw_parts(DevAddr::new(BASE + ARENA_SPAN + 16).ptr::<u8>(), b.len()), &b[..], "the body lies at the block's start");
    });
}

#[test]
fn a_memory_with_no_block_refuses_with_the_memory_cause_and_places_nothing() {
    let ram = Ram::at(BASE, 1 << 20);
    let (b, _) = body(48, 4000);
    let _lock = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut memory = memory(&ram, None);
    ram.with(|| {
        let mut placer = PackagePlacer::new();
        assert_eq!(placer.begin(b.len() as u32, &b, &mut memory), Err(E_NOMEM));
        assert_eq!(placer.extent(), None);
        let st = unsafe { crate::platform::st() };
        let e = &st.log[(st.log_next.wrapping_sub(1) as usize) % dkrt_abi::runtime_state::LOG_ENTRIES];
        assert_eq!((&e.msg[..14], e.value), (&b"memory refused"[..], crate::memory::MemoryRefusal::NoBlock.code()), "the refusal is reported with its code");
    });
}

#[test]
fn a_header_that_does_not_read_is_refused_before_the_memory_is_asked() {
    let ram = Ram::at(BASE, 1 << 20);
    let (b, _) = body(48, 4000);
    let mut memory = memory(&ram, Some(4096));
    let mut placer = PackagePlacer::new();
    assert_eq!(placer.begin(b.len() as u32 + 1, &b, &mut memory), Err(E_FORMAT), "a size the header does not name");
    assert!(memory.package().0.is_null(), "no block was claimed");
}
