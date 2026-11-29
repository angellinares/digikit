//! The claim of a device: `RuntimeMemory` over the source its device file names (`[memory] runtime_buffers`).

use super::{runtime_memory, FirmwareHeap, MemoryRefusal, StaticReserve};
use dkrt_abi::platform::RuntimeBuffers;

/// Claim the runtime's memory from the source of this device's profile. Once, at boot.
pub(crate) unsafe fn claim_for_device() -> Result<(), MemoryRefusal> {
    // if chain, no `match` (see `RuntimeBuffers`)
    if crate::platform::profile().runtime_buffers == RuntimeBuffers::Heap {
        runtime_memory().claim(&mut FirmwareHeap::firmware())
    } else {
        runtime_memory().claim(&mut StaticReserve::new())
    }
}
