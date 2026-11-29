use super::*;
use dkrt_abi::dev_addr::DevAddr;
use crate::memory::fake_source::{asked_of_heap as asked, fake_heap as heap, Ram};

const HEAP: u32 = 0x4400_0000;

#[test]
fn a_request_for_zero_bytes_never_reaches_the_allocator() {
    let mut h = heap(0x4400_0000);
    assert_eq!(unsafe { h.claim(Block::Arena, 0) }, None);
    assert!(asked().is_empty(), "alloc(0) executes `illegal` on the device");
}

#[test]
fn no_block_from_the_allocator_is_none() {
    let mut h = heap(0);
    assert_eq!(unsafe { h.claim(Block::Arena, 851_968) }, None);
    assert_eq!(asked().len(), 1, "one try, no retry");
}

#[test]
fn the_block_is_16_byte_aligned_whatever_the_allocator_returns_and_holds_what_was_asked() {
    for at in [0x4400_0000u32, 0x4400_0004, 0x4400_000c, 0x4400_0010] {
        let ram = Ram::at(HEAP, 1 << 20);
        let mut h = heap(at);
        let b = ram.with(|| unsafe { h.claim(Block::Arena, 851_968) }).expect("a block");
        assert_eq!(b.base.get() & 15, 0, "{at:#x}");
        assert!(b.base.get() >= at && b.base.get() - at < 16, "{at:#x}: rounded up inside the allocator's block");
        assert!(b.len >= 851_968, "{at:#x}");
        assert!(b.base.get() + b.len <= at + asked()[0], "{at:#x}: the block ends inside what the allocator gave");
    }
}

#[test]
fn one_request_per_claim_and_it_is_a_multiple_of_16() {
    let ram = Ram::at(HEAP, 4096);
    let mut h = heap(HEAP);
    ram.with(|| unsafe { h.claim(Block::Arena, 100) });
    let asked = asked();
    assert_eq!(asked.len(), 1);
    assert!(asked[0] % 16 == 0 && asked[0] >= 100 + 16, "{asked:?}");
}

#[test]
fn the_block_is_zeroed_whatever_the_heap_held_and_nothing_outside_it_is_touched() {
    let ram = Ram::at(HEAP, 1 << 20);
    ram.with(|| unsafe {
        core::ptr::write_bytes(DevAddr::new(HEAP).ptr::<u8>(), 0xa5, 1 << 20);
        let mut h = heap(HEAP + 4);
        let b = h.claim(Block::Arena, 851_968).expect("a block");
        let inside = core::slice::from_raw_parts(b.base.ptr::<u8>(), b.len as usize);
        assert!(inside.iter().all(|x| *x == 0), "every byte of the claimed block reads zero");
        let before = core::slice::from_raw_parts(DevAddr::new(HEAP).ptr::<u8>(), (b.base.get() - HEAP) as usize);
        assert!(before.iter().all(|x| *x == 0xa5), "the bytes before the aligned block are the allocator's");
    });
}

#[test]
fn the_heap_gives_either_block_the_same_for_the_same_request() {
    let ram = Ram::at(HEAP, 1 << 20);
    let mut h = heap(HEAP + 4);
    let (arena, package) = ram.with(|| unsafe { (h.claim(Block::Arena, 1000), h.claim(Block::Package, 1000)) });
    assert_eq!(arena.map(|b| b.len), package.map(|b| b.len), "the block kind does not change the claim");
    assert_eq!(asked(), [(1000u32 + 31) & !15; 2], "each is a request of the rounded size and the room for alignment");
}
