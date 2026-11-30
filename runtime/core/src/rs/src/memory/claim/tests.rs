use super::*;
use crate::memory::boot_memory;
use crate::memory::device_source::DeviceSource;
use crate::memory::fake_source::{fake_heap, Ram};
use crate::fake_platform::test_arena::TestArena;
use crate::test_lock::LOCK;
use dkrt_sdk::PACKAGE_BYTES;

#[test]
fn a_static_device_gets_the_reserve_and_a_heap_device_the_heap() {
    assert!(matches!(source_of(RuntimeBuffers::Static), DeviceSource::Static(_)));
    assert!(matches!(source_of(RuntimeBuffers::Heap), DeviceSource::Heap(_)));
}

#[test]
fn the_device_word_one_is_the_heap_and_any_other_is_static() {
    assert_eq!(RuntimeBuffers::from_word(1), RuntimeBuffers::Heap);
    assert_eq!(RuntimeBuffers::from_word(0), RuntimeBuffers::Static);
    assert_eq!(RuntimeBuffers::from_word(7), RuntimeBuffers::Static);
}

#[test]
fn the_package_claim_of_each_device_source_sets_the_length_the_capacity_report_reads() {
    let published = || unsafe { crate::boot::info().package_block_bytes };
    // a static device: the reserve's block of PACKAGE_BYTES, once the package's need is known
    {
        let _arena = TestArena::lock();
        unsafe {
            assert_eq!(published(), 0, "no package block before the need is known");
            let len = boot_memory().claim_package(1000).expect("the reserve has the package span").len();
            assert_eq!((len as usize, published() as usize), (PACKAGE_BYTES, PACKAGE_BYTES));
        }
    }
    // a heap device: the need rounded up to 16; nothing when the heap refuses
    let _lock = LOCK.lock_with_package().unwrap_or_else(|e| e.into_inner());
    let heap = Ram::at(0x5000_0000, 1 << 20);
    heap.with(|| unsafe {
        crate::memory::test_claim::claim_arena_over(DeviceSource::Heap(fake_heap(0x5000_0004))).unwrap();
        fake_heap(0);
        assert!(boot_memory().claim_package(1000).is_err());
        assert_eq!(published(), 0);
        fake_heap(0x5008_0004);
        assert_eq!(boot_memory().claim_package(1000).map(|b| b.len()), Ok(1008));
        assert_eq!(published(), 1008);
        crate::memory::test_claim::release();
    });
}
