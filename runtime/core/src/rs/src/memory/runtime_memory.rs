//! `RuntimeMemory`: the owner of the runtime's arena and system package block.
//!
//! One `claim` at boot asks a `MemorySource` for a single block that holds both (`[guard][arena][guard] [guard][package][guard]`) and carves it; `arena()` and `package()` give a
//! block's device address and length; `check_guards` finds a write that ran off either block. Before a claim, and after a refused one, both blocks are empty (null, 0), so the
//! package placer finds no room and the boot runs core-only (`stage1`: a package that has no room is damaged).
//!
//! The state is one `repr(C)` cell, `DKRT_MEM`, that host tools read by symbol: a word `claimed` (0 or 1), then the arena's base and length, then the package's base and length, then `broken` (0, or the `MemoryRefusal::code` of the first broken guard that `check_guards` found), all
//! device addresses and byte counts. The cell holds the claimed addresses wherever the source put them, so a tool needs no link-time symbol of a buffer.

use super::guarded_block::{End, GuardedBlock};
use super::refusal::MemoryRefusal;
use super::source::MemorySource;
use core::ptr::addr_of_mut;
use dkrt_abi::dev_addr::DevAddr;
use dkrt_sdk::{ARENA_BYTES, PACKAGE_BYTES};

/// The bytes of the one block the runtime claims: the arena and the package block with their guards.
pub(super) const CLAIM_BYTES: u32 = GuardedBlock::span(ARENA_BYTES as u32) + GuardedBlock::span(PACKAGE_BYTES as u32);

#[repr(C)]
pub(crate) struct RuntimeMemory {
    claimed: u32,
    arena: GuardedBlock,
    package: GuardedBlock,
    broken: u32,
}

#[no_mangle]
pub static mut DKRT_MEM: RuntimeMemory = RuntimeMemory::unclaimed();

/// The runtime's memory.
pub(crate) fn runtime_memory() -> &'static mut RuntimeMemory {
    // SAFETY: the claim runs once, in the boot task; the other users read after it, and `check_guards` writes nothing.
    unsafe { &mut *addr_of_mut!(DKRT_MEM) }
}

impl RuntimeMemory {
    pub(crate) const fn unclaimed() -> RuntimeMemory {
        RuntimeMemory { claimed: 0, arena: GuardedBlock::EMPTY, package: GuardedBlock::EMPTY, broken: 0 }
    }

    /// Claim the arena and the package block from `source`, once. A refusal leaves both blocks empty.
    pub(crate) unsafe fn claim<S: MemorySource>(&mut self, source: &mut S) -> Result<(), MemoryRefusal> {
        if self.claimed != 0 {
            return Err(MemoryRefusal::AlreadyClaimed);
        }
        let span = source.claim(CLAIM_BYTES).ok_or(MemoryRefusal::NoBlock)?;
        if span.base.is_null() || span.len < CLAIM_BYTES || span.base.get() & 15 != 0 {
            return Err(MemoryRefusal::UnfitBlock);
        }
        let arena = GuardedBlock::within(span.base, ARENA_BYTES as u32);
        let package = GuardedBlock::within(span.base.add(GuardedBlock::span(ARENA_BYTES as u32)), PACKAGE_BYTES as u32);
        arena.seal();
        package.seal();
        self.arena = arena;
        self.package = package;
        self.claimed = 1;
        Ok(())
    }

    /// The module arena: its device address and its length (null and 0 before a claim).
    pub(crate) fn arena(&self) -> (DevAddr, u32) {
        (self.arena.base(), self.arena.len())
    }

    /// The system package block: its device address and its length (null and 0 before a claim).
    pub(crate) fn package(&self) -> (DevAddr, u32) {
        (self.package.base(), self.package.len())
    }

    /// Are the guards of both blocks whole? The refusal names the broken one; the first is kept in `broken`.
    pub(crate) unsafe fn check_guards(&mut self) -> Result<(), MemoryRefusal> {
        let found = self.find_broken();
        if let Err(refusal) = found {
            if self.broken == 0 {
                self.broken = refusal.code();
            }
        }
        found
    }

    /// The code of the first broken guard `check_guards` found, 0 when none.
    pub(crate) fn broken(&self) -> u32 {
        self.broken
    }

    unsafe fn find_broken(&self) -> Result<(), MemoryRefusal> {
        // if chains, no `match` (see `MemoryRefusal`)
        let a = self.arena.check();
        if a == Err(End::Head) {
            return Err(MemoryRefusal::ArenaUnderrun);
        }
        if a == Err(End::Tail) {
            return Err(MemoryRefusal::ArenaOverrun);
        }
        let p = self.package.check();
        if p == Err(End::Head) {
            return Err(MemoryRefusal::PackageUnderrun);
        }
        if p == Err(End::Tail) {
            return Err(MemoryRefusal::PackageOverrun);
        }
        Ok(())
    }

    /// Back to unclaimed, for a host test that claims again.
    #[cfg(test)]
    pub(crate) fn release(&mut self) {
        *self = RuntimeMemory::unclaimed();
    }
}

#[cfg(test)]
mod tests;
