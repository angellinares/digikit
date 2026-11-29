//! `DeviceSource`: the one `MemorySource` of the device the runtime runs on, chosen once at boot from `[memory] runtime_buffers` (`claim_for_device`): the static reserve or the
//! firmware's heap. It is the only place that holds both; `RuntimeMemory` sees a source. An enum, not a `dyn` box: the runtime has no allocator.

use super::firmware_heap::FirmwareHeap;
use super::source::{Block, MemorySource, Span};
use super::static_reserve::StaticReserve;

pub(crate) enum DeviceSource {
    Static(StaticReserve),
    Heap(FirmwareHeap),
}

impl DeviceSource {
    /// The source of the cell before the boot's choice: the static reserve, which is the runtime's bss as it is linked (it holds no state, so choosing it again changes nothing). The
    /// cell is a static initialised at link time, before the device file's word can be read, so it cannot be built over the source its device names; `claim_for_device` chooses.
    pub(crate) const LINKED: DeviceSource = DeviceSource::Static(StaticReserve::new());
}

impl MemorySource for DeviceSource {
    fn on_firmware_heap(&self) -> bool {
        matches!(self, DeviceSource::Heap(_))
    }

    unsafe fn claim(&mut self, block: Block, bytes: u32) -> Option<Span> {
        // if chain, no `match` (see `MemoryRefusal`)
        if let DeviceSource::Static(reserve) = self {
            reserve.claim(block, bytes)
        } else if let DeviceSource::Heap(heap) = self {
            heap.claim(block, bytes)
        } else {
            None
        }
    }
}
