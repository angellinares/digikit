//! The runtime's own memory: the module arena and the system package block, claimed from one `MemorySource`: the arena at boot, the
//! package block by the package's need when stage 1 has read its header.
//!
//! `RuntimeMemory` (`runtime_memory.rs`) is the one owner. A source (`source.rs`) is the seam: `StaticReserve` is the runtime's bss (a fixed span for each block), `FirmwareHeap` a never-freed block of
//! the firmware's heap per claim; `DeviceSource` holds the one a device uses (an enum: no allocator for a `dyn` box). The device file's `[memory] runtime_buffers` says which a device uses (`claim_for_device`); the
//! rest of the runtime reads the blocks from `RuntimeMemory` (a pointer and a length), never from a link-time symbol. The staging buffer, the upload buffer, the recovery
//! path and the resident code stay static: they must not depend on an allocation.

mod audit;
mod claim;
mod device_source;
mod firmware_heap;
mod guarded_block;
mod refusal;
mod runtime_buffers;
mod runtime_memory;
mod source;
mod static_reserve;

#[cfg(test)]
pub(crate) mod fake_source;
#[cfg(test)]
pub(crate) mod test_claim;

pub(crate) use audit::audit;
pub(crate) use claim::claim_for_device;
pub(crate) use firmware_heap::FirmwareHeap;
#[cfg(test)]
pub(crate) use guarded_block::GuardedBlock;
pub(crate) use refusal::MemoryRefusal;
pub(crate) use device_source::DeviceSource;
pub(crate) use runtime_memory::{boot_memory, runtime_memory, MemoryState};
pub use runtime_memory::RuntimeMemory;
pub use source::MemorySource;
#[cfg(test)]
pub(crate) use source::Span;
pub(crate) use static_reserve::StaticReserve;
