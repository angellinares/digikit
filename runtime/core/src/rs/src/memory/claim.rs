//! The claim of a device: `RuntimeMemory` over the source its device file names (`[memory] runtime_buffers`). The boot is the only caller of `claim_for_device` (it chooses the
//! source and claims the arena); the package block is claimed later by stage 1's placer, which the boot hands the same `RuntimeMemory` (`boot_memory()`).

use super::device_source::DeviceSource;
use super::runtime_buffers::RuntimeBuffers;
use super::runtime_memory::boot_memory;
use super::{FirmwareHeap, MemoryRefusal, StaticReserve};

/// Choose this device's source from its file and claim the arena. Once, at boot.
pub(crate) unsafe fn claim_for_device() -> Result<(), MemoryRefusal> {
    let buffers = RuntimeBuffers::from_word(crate::dev::runtime_buffers());
    let memory = boot_memory();
    memory.choose_source(source_of(buffers));
    memory.claim_arena()
}

/// The source `buffers` names; the other is not built.
fn source_of(buffers: RuntimeBuffers) -> DeviceSource {
    if buffers == RuntimeBuffers::Heap {
        DeviceSource::Heap(FirmwareHeap::firmware())
    } else {
        DeviceSource::Static(StaticReserve::new())
    }
}

#[cfg(test)]
mod tests;
