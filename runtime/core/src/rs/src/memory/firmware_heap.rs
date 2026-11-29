//! `FirmwareHeap`: a `MemorySource` over the firmware's heap (operator new, the buddy allocator; finding 162 section 1). One call per block, never freed; it gives each block the same, whichever it is.
//!
//! The allocator executes an illegal instruction on a request for 0 bytes and on a free of a pointer it did not give, so this source never asks for 0 and never frees. It returns
//! NULL when it has no block. The request is rounded up to 16 and 16 bytes longer, and the block is aligned up to 16: the claim does not depend on the allocator's alignment. The block
//! is `bytes` rounded up to 16 long (the rest of the allocator's block is slack the runtime does not use).

use super::source::{Block, MemorySource, Span};
use dkrt_abi::dev_addr::DevAddr;

/// The firmware's operator new as a function of device addresses: a block of `size` bytes, 0 for NULL.
pub(crate) type AllocFn = unsafe fn(u32) -> u32;

pub(crate) struct FirmwareHeap {
    alloc: AllocFn,
}

impl FirmwareHeap {
    /// A heap over the allocator `alloc`.
    pub(crate) const fn new(alloc: AllocFn) -> FirmwareHeap {
        FirmwareHeap { alloc }
    }

    /// The firmware's own allocator (`dk_fw_alloc`).
    pub(crate) const fn firmware() -> FirmwareHeap {
        FirmwareHeap::new(firmware_new)
    }
}

unsafe fn firmware_new(size: u32) -> u32 {
    DevAddr::of_ptr(crate::platform::fw_alloc(size)).get()
}

impl MemorySource for FirmwareHeap {
    fn on_firmware_heap(&self) -> bool {
        true
    }

    unsafe fn claim(&mut self, _block: Block, bytes: u32) -> Option<Span> {
        if bytes == 0 {
            return None;
        }
        // 16 more than asked, so that the block can start on a 16-byte boundary wherever the allocator put it
        let want = bytes.checked_add(31)? & !15;
        let at = (self.alloc)(want);
        if at == 0 {
            return None;
        }
        let base = (at + 15) & !15;
        // the heap's memory is whatever its last owner left; the runtime's block must read as the zeroed bss it replaces
        core::ptr::write_bytes(DevAddr::new(base).ptr::<u8>(), 0, (want - (base - at)) as usize);
        Some(Span { base: DevAddr::new(base), len: (bytes + 15) & !15 })
    }
}

#[cfg(test)]
mod tests;
