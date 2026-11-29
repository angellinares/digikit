//! What a host test may do with the runtime's memory that the boot alone does in the runtime: choose its source, claim the arena and give it all back.

use super::device_source::DeviceSource;
use super::runtime_memory::boot_memory;
use super::{MemoryRefusal, StaticReserve};

/// Back to unclaimed, over the linked source.
pub(crate) fn release() {
    unsafe { boot_memory().release(DeviceSource::LINKED) }
}

/// The boot's claim of a device whose file says "static", after a release: the static reserve, the arena claimed.
pub(crate) fn claim_static() {
    claim_arena_over(DeviceSource::Static(StaticReserve::new())).expect("the static reserve has the arena's span")
}

/// The boot's claim over `source`, after a release: it is the memory's source and the arena is claimed from it.
pub(crate) fn claim_arena_over(source: DeviceSource) -> Result<(), MemoryRefusal> {
    release();
    unsafe {
        let memory = boot_memory();
        memory.choose_source(source);
        memory.claim_arena()
    }
}

/// The boot's claim on a heap device, after a release: the arena from the fake allocator answering `arena_at` (`fake_source::fake_heap` sets the answer of the claims after it).
pub(crate) fn claim_heap(arena_at: u32) -> Result<(), MemoryRefusal> {
    claim_arena_over(DeviceSource::Heap(super::fake_source::fake_heap(arena_at)))
}

/// The guard check over both blocks.
pub(crate) fn check_guards() -> Result<(), MemoryRefusal> {
    unsafe { boot_memory().check_guards() }
}
