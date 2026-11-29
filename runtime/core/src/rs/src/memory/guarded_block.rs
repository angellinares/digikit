//! `GuardedBlock`: a block of memory with a guard of `GUARD` bytes before and after it (`guard_bytes` of `runtime/core/memory.toml`). `seal` writes the guards, `check` finds a broken one. The guards lie outside the block, so
//! the block keeps every byte of its contract size (`ARENA_BYTES`, `PACKAGE_BYTES`).

use dkrt_abi::dev_addr::DevAddr;
use dkrt_abi::mem::{read32, write32};

/// The bytes of one guard: one cache line (`guard_bytes` of `runtime/core/memory.toml`, which a test of `RuntimeMemory` checks).
pub(crate) const GUARD: u32 = 16;
const GUARD_WORDS: u32 = GUARD / 4;
/// A word of the guard before a block ("memH") and after it ("memT").
const HEAD_WORD: u32 = 0x6d65_6d48;
const TAIL_WORD: u32 = 0x6d65_6d54;

/// Which guard of a block is broken.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum End {
    Head,
    Tail,
}

/// A block and its two guards. `repr(C)` and two words: `RuntimeMemory`'s cell is read by host tools (base, then length).
#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct GuardedBlock {
    base: u32,
    len: u32,
}

/// The offsets of the two words, for the test of the cell's layout.
#[cfg(test)]
pub(super) const BASE_OFFSET: usize = core::mem::offset_of!(GuardedBlock, base);
#[cfg(test)]
pub(super) const LEN_OFFSET: usize = core::mem::offset_of!(GuardedBlock, len);

impl GuardedBlock {
    /// The bytes of one guard.
    pub(crate) const GUARD: u32 = GUARD;

    /// No block.
    pub(crate) const EMPTY: GuardedBlock = GuardedBlock { base: 0, len: 0 };

    /// The bytes a block of `len` takes with its guards.
    pub(crate) const fn span(len: u32) -> u32 {
        len + 2 * GUARD
    }

    /// The block of `len` bytes inside the span that starts at `span_base` (its head guard first). Writes nothing: `seal` does.
    pub(crate) fn within(span_base: DevAddr, len: u32) -> GuardedBlock {
        GuardedBlock { base: span_base.add(GUARD).get(), len }
    }

    /// The first byte of the block (after the head guard); null when there is no block.
    pub(crate) fn base(&self) -> DevAddr {
        DevAddr::new(self.base)
    }

    pub(crate) fn len(&self) -> u32 {
        self.len
    }

    /// Write both guards.
    pub(crate) unsafe fn seal(&self) {
        let head = self.base().add(0u32.wrapping_sub(GUARD));
        let tail = self.base().add(self.len);
        let mut i = 0;
        while i < GUARD_WORDS {
            write32(head.add(4 * i), HEAD_WORD);
            write32(tail.add(4 * i), TAIL_WORD);
            i += 1;
        }
    }

    /// `Ok` when both guards are as `seal` wrote them; the broken one otherwise (the head first). An empty block has none and is `Ok`.
    pub(crate) unsafe fn check(&self) -> Result<(), End> {
        if self.base == 0 {
            return Ok(());
        }
        let head = self.base().add(0u32.wrapping_sub(GUARD));
        let tail = self.base().add(self.len);
        let mut i = 0;
        while i < GUARD_WORDS {
            if read32(head.add(4 * i)) != HEAD_WORD {
                return Err(End::Head);
            }
            i += 1;
        }
        i = 0;
        while i < GUARD_WORDS {
            if read32(tail.add(4 * i)) != TAIL_WORD {
                return Err(End::Tail);
            }
            i += 1;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests;
