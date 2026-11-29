//! Fakes for the tests of the memory seam: a `MemorySource` that answers what the test says and records what it was asked, and a block of host RAM that a test maps at a device
//! address.

use super::source::{Block, MemorySource, Span};
use crate::fake_platform::address_map::AddressMap;
use dkrt_abi::dev_addr::DevAddr;
use std::boxed::Box;
use std::vec::Vec;

/// A source that answers what the test says, one answer per request (the last one again when the list runs out), and keeps every request.
pub(crate) struct FakeSource {
    pub asked: Vec<u32>,
    /// The block of each request, in the order of `asked`.
    pub asked_for: Vec<Block>,
    answers: Vec<Option<Span>>,
    heap: bool,
}

impl FakeSource {
    /// One fixed answer for every request.
    pub(crate) fn giving(answer: Option<Span>) -> FakeSource {
        FakeSource::giving_in_turn(std::vec![answer])
    }

    /// A block of `len` bytes at `base` for every request, or none.
    pub(crate) fn spanning(base: DevAddr, len: Option<u32>) -> FakeSource {
        FakeSource::giving(len.map(|len| Span { base, len }))
    }

    /// The first answer to the first request, the second to the second, and so on.
    pub(crate) fn giving_in_turn(answers: Vec<Option<Span>>) -> FakeSource {
        FakeSource { asked: Vec::new(), asked_for: Vec::new(), answers, heap: false }
    }

    /// The same source, standing for the firmware heap.
    pub(crate) fn as_heap(mut self) -> FakeSource {
        self.heap = true;
        self
    }
}

impl MemorySource for FakeSource {
    fn on_firmware_heap(&self) -> bool {
        self.heap
    }

    unsafe fn claim(&mut self, block: Block, bytes: u32) -> Option<Span> {
        self.asked.push(bytes);
        self.asked_for.push(block);
        let at = (self.asked.len() - 1).min(self.answers.len() - 1);
        self.answers[at]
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
    pub(crate) fn block(&self) -> Span {
        Span { base: self.base, len: self.len }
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

