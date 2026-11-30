//! `MemorySource`: where `RuntimeMemory` gets its blocks. The seam a fake stands in for.

use dkrt_abi::dev_addr::DevAddr;

/// A span of device memory a source gave: its device address and its size in bytes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Span {
    pub base: DevAddr,
    pub len: u32,
}

/// Which block of the runtime a claim is for. A source that keeps one fixed span per block (`StaticReserve`) answers by it, so the answer does not depend on the order of the claims.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Block {
    /// The module arena.
    Arena,
    /// The system package block.
    Package,
}

/// A place the runtime's blocks can come from. A span is 16-byte aligned (the ColdFire cache line), at least `bytes` long, and the runtime keeps it for the whole run: a source
/// gives nothing back.
pub trait MemorySource {
    /// A span of at least `bytes` (more than 0) for `block`, or `None` when the source has none.
    unsafe fn claim(&mut self, block: Block, bytes: u32) -> Option<Span>;

    /// Is this source the firmware's heap (its blocks are heap blocks, and the capacity report shows the heap)? The static reserve is not.
    fn on_firmware_heap(&self) -> bool;
}
