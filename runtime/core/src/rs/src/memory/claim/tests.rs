use super::*;
use crate::memory::fake_source::{FakeSource, Ram};
use crate::memory::runtime_memory::CLAIM_BYTES;

const BASE: u32 = 0x4000_0000;

#[test]
fn a_static_device_claims_from_the_reserve_and_never_asks_the_heap() {
    let ram = Ram::at(BASE, CLAIM_BYTES);
    ram.with(|| unsafe {
        let (mut heap, mut reserve) = (FakeSource::giving(None), FakeSource::giving(Some(ram.block())));
        let mut memory = RuntimeMemory::unclaimed();
        assert_eq!(claim_from(&mut memory, RuntimeBuffers::Static, &mut heap, &mut reserve), Ok(()));
        assert_eq!((heap.asked.len(), reserve.asked.len()), (0, 1));
        assert!(!memory.arena().0.is_null());
    });
}

#[test]
fn a_heap_device_claims_from_the_heap_and_never_asks_the_reserve() {
    let ram = Ram::at(BASE, CLAIM_BYTES);
    ram.with(|| unsafe {
        let (mut heap, mut reserve) = (FakeSource::giving(Some(ram.block())), FakeSource::giving(None));
        let mut memory = RuntimeMemory::unclaimed();
        assert_eq!(claim_from(&mut memory, RuntimeBuffers::Heap, &mut heap, &mut reserve), Ok(()));
        assert_eq!((heap.asked.len(), reserve.asked.len()), (1, 0));
        assert!(!memory.arena().0.is_null());
    });
}

#[test]
fn a_heap_without_a_block_refuses_and_does_not_fall_back_to_the_reserve() {
    let mut heap = FakeSource::giving(None);
    let mut reserve = FakeSource::giving(None);
    let mut memory = RuntimeMemory::unclaimed();
    assert_eq!(unsafe { claim_from(&mut memory, RuntimeBuffers::Heap, &mut heap, &mut reserve) }, Err(MemoryRefusal::NoBlock));
    assert!(reserve.asked.is_empty());
}

#[test]
fn the_device_word_one_is_the_heap_and_any_other_is_static() {
    assert_eq!(RuntimeBuffers::from_word(1), RuntimeBuffers::Heap);
    assert_eq!(RuntimeBuffers::from_word(0), RuntimeBuffers::Static);
    assert_eq!(RuntimeBuffers::from_word(7), RuntimeBuffers::Static);
}
