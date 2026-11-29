//! Fakes for the tests of the memory seam: a `MemorySource` that answers what the test says and records what it was asked, and a block of host RAM that a test maps at a device
//! address.

use super::source::{Block, MemorySource};
use crate::fake_platform::address_map::AddressMap;
use dkrt_abi::dev_addr::DevAddr;
use std::boxed::Box;
use std::vec::Vec;

/// A source that gives one fixed answer and keeps every request.
pub(crate) struct FakeSource {
    pub asked: Vec<u32>,
    answer: Option<Block>,
}

impl FakeSource {
    pub(crate) fn giving(answer: Option<Block>) -> FakeSource {
        FakeSource { asked: Vec::new(), answer }
    }
}

impl MemorySource for FakeSource {
    unsafe fn claim(&mut self, bytes: u32) -> Option<Block> {
        self.asked.push(bytes);
        self.answer
    }
}

/// `len` bytes of 16-byte aligned host RAM, mapped at the device address `base` of its own address map.
pub(crate) struct Ram {
    // the map points into `_mem`, which the box keeps in place
    _mem: Box<[u128]>,
    map: AddressMap,
    pub base: DevAddr,
    pub len: u32,
}

impl Ram {
    pub(crate) fn at(base: u32, len: u32) -> Ram {
        let mut mem = std::vec![0u128; (len as usize).div_ceil(16)].into_boxed_slice();
        let map = AddressMap::new();
        map.map(base..base + len, mem.as_mut_ptr() as *mut u8);
        Ram { _mem: mem, map, base: DevAddr::new(base), len }
    }

    /// The whole of it as a block.
    pub(crate) fn block(&self) -> Block {
        Block { base: self.base, len: self.len }
    }

    /// Run `body` with the RAM mapped as the device's memory.
    pub(crate) fn with<R>(&self, body: impl FnOnce() -> R) -> R {
        self.map.with_addresses(body)
    }
}

std::thread_local! {
    static ASKED: core::cell::RefCell<Vec<u32>> = const { core::cell::RefCell::new(Vec::new()) };
    static ANSWER: core::cell::Cell<u32> = const { core::cell::Cell::new(0) };
}

/// A `FirmwareHeap` allocator that records the request and answers `answer` (0 is NULL); the record and the answer are this thread's.
pub(crate) fn fake_heap(answer: u32) -> super::FirmwareHeap {
    ASKED.with(|a| a.borrow_mut().clear());
    ANSWER.with(|a| a.set(answer));
    super::FirmwareHeap::new(fake_new)
}

unsafe fn fake_new(size: u32) -> u32 {
    ASKED.with(|a| a.borrow_mut().push(size));
    ANSWER.with(|a| a.get())
}

/// The sizes the fake allocator was asked for since `fake_heap`.
pub(crate) fn asked_of_heap() -> Vec<u32> {
    ASKED.with(|a| a.borrow().clone())
}
