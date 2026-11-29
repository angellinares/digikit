//! The claim of a device: `RuntimeMemory` over the source its device file names (`[memory] runtime_buffers`). The boot is the only caller of `claim_for_device`.

use super::runtime_buffers::RuntimeBuffers;
use super::runtime_memory::{owner, RuntimeMemory};
use super::source::MemorySource;
use super::{FirmwareHeap, MemoryRefusal, StaticReserve};

/// Claim the runtime's memory from the source this device's file names. Once, at boot.
pub(crate) unsafe fn claim_for_device() -> Result<(), MemoryRefusal> {
    let buffers = RuntimeBuffers::from_word(crate::dev::runtime_buffers());
    claim_from(owner(), buffers, &mut FirmwareHeap::firmware(), &mut StaticReserve::new())
}

/// Claim `memory` from `heap` or from `reserve`, whichever `buffers` names; the other is not asked.
pub(super) unsafe fn claim_from<H: MemorySource, R: MemorySource>(memory: &mut RuntimeMemory, buffers: RuntimeBuffers, heap: &mut H, reserve: &mut R) -> Result<(), MemoryRefusal> {
    if buffers == RuntimeBuffers::Heap {
        memory.claim(heap)
    } else {
        memory.claim(reserve)
    }
}

#[cfg(test)]
mod tests;
