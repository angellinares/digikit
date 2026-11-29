//! `MemorySource`: where `RuntimeMemory` gets its one block. The seam a fake stands in for.

use dkrt_abi::dev_addr::DevAddr;

/// A block of device memory a source gave: its device address and its size in bytes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Block {
    pub base: DevAddr,
    pub len: u32,
}

/// A place the runtime's block can come from. The block is 16-byte aligned (the ColdFire cache line), at least `bytes` long, and the runtime keeps it for the whole run: a source
/// gives nothing back.
pub trait MemorySource {
    /// A block of at least `bytes` (more than 0), or `None` when the source has none.
    unsafe fn claim(&mut self, bytes: u32) -> Option<Block>;
}
