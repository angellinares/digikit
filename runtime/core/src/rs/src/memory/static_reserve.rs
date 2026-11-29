//! `StaticReserve`: the runtime's bss as a `MemorySource`. Today's layout: the arena and the package block are `DKRT_RESERVE`, sized for them and their guards, in `cf.expansion`
//! with the resident object (patchkit places it there, so no static of a module can overlap it, and the reset-path loader zeroes it).

use super::runtime_memory::CLAIM_BYTES;
use super::source::{Block, MemorySource};
use core::ptr::addr_of_mut;
use dkrt_abi::dev_addr::DevAddr;

#[repr(C, align(16))]
pub struct Reserve(pub [u8; CLAIM_BYTES as usize]);

/// The runtime's block when `[memory] runtime_buffers = "static"`. Host tools find it by this symbol on such a device; a device whose buffers come from elsewhere has none.
#[no_mangle]
pub static mut DKRT_RESERVE: Reserve = Reserve([0; CLAIM_BYTES as usize]);

/// The bss reserve. It has one block to give.
pub(crate) struct StaticReserve;

impl StaticReserve {
    pub(crate) const fn new() -> StaticReserve {
        StaticReserve
    }
}

#[cfg(test)]
impl StaticReserve {
    /// The reserve's host memory and length, for the host's address map.
    pub(crate) fn host_block() -> (*mut u8, u32) {
        (addr_of_mut!(DKRT_RESERVE) as *mut u8, CLAIM_BYTES)
    }
}

impl MemorySource for StaticReserve {
    unsafe fn claim(&mut self, bytes: u32) -> Option<Block> {
        if bytes == 0 || bytes > CLAIM_BYTES {
            return None;
        }
        Some(Block { base: DevAddr::of_ptr(addr_of_mut!(DKRT_RESERVE)), len: CLAIM_BYTES })
    }
}

#[cfg(test)]
mod tests;
