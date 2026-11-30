//! `StaticReserve`: the runtime's bss as a `MemorySource`. The reserve is `DKRT_RESERVE`, one linked static in `cf.expansion` with the resident object (patchkit places it there,
//! so no static of a module can overlap it, and the reset-path loader zeroes it), laid out as two spans: the arena's with its guards, then the package block's of `PACKAGE_BYTES`
//! with its guards. A claim for a block is served that block's span, whatever it asked, as long as the span holds what it asked for; a claim over its span is refused. The source
//! keeps no state: the answer depends on the block named, not on what was claimed before.

use super::guarded_block::GuardedBlock;
use super::source::{Block, MemorySource, Span};
use core::ptr::addr_of_mut;
use dkrt_abi::dev_addr::DevAddr;
use dkrt_sdk::{ARENA_BYTES, PACKAGE_BYTES};

const ARENA_SPAN: u32 = GuardedBlock::span(ARENA_BYTES as u32);
const PACKAGE_SPAN: u32 = GuardedBlock::span(PACKAGE_BYTES as u32);
/// The bytes of the reserve: the two spans.
pub(super) const RESERVE_BYTES: u32 = ARENA_SPAN + PACKAGE_SPAN;

#[repr(C, align(16))]
pub struct Reserve(pub [u8; RESERVE_BYTES as usize]);

/// The runtime's bss when `[memory] runtime_buffers = "static"`. Host tools find it by this symbol on such a device; a device whose buffers come from elsewhere has none.
#[no_mangle]
pub static mut DKRT_RESERVE: Reserve = Reserve([0; RESERVE_BYTES as usize]);

/// The bss reserve: a fixed span for each block.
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
        (addr_of_mut!(DKRT_RESERVE) as *mut u8, RESERVE_BYTES)
    }
}

impl MemorySource for StaticReserve {
    fn on_firmware_heap(&self) -> bool {
        false
    }

    unsafe fn claim(&mut self, block: Block, bytes: u32) -> Option<Span> {
        // the block's span: where it starts and how long it is; if, no `match` (see `MemoryRefusal`)
        let (at, len) = if block == Block::Arena { (0, ARENA_SPAN) } else { (ARENA_SPAN, PACKAGE_SPAN) };
        if bytes == 0 || bytes > len {
            return None;
        }
        Some(Span { base: DevAddr::of_ptr(addr_of_mut!(DKRT_RESERVE)).add(at), len })
    }
}

#[cfg(test)]
mod tests;
