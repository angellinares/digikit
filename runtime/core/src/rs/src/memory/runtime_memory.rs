//! `RuntimeMemory`: the owner of the runtime's arena and system package block.
//!
//! One `claim` at boot asks a `MemorySource` for a single block that holds both (`[guard][arena][guard] [guard][package][guard]`) and carves it; `arena()` and `package()` give a
//! block's device address and length; `check_guards` finds a write that ran off either block. Before a claim, and after a refused one, both blocks are empty (null, 0), so the
//! package placer finds no room and the boot runs core-only (`stage1`: a package that has no room is damaged).
//!
//! The state is one `repr(C)` cell, `DKRT_MEM`, that host tools read by symbol: the arena's base and length, then the package's base and length, then `broken` (0, or the `MemoryRefusal::code` of the first broken guard that `check_guards` found), all
//! device addresses and byte counts (the offsets are the `[cell]` table of `runtime/core/memory.toml`, which the tools read and a test checks against the struct). The cell holds the claimed addresses wherever the source put them, so a tool needs no link-time symbol of a buffer. A block is claimed
//! when it is not empty: there is no separate flag.
//!
//! Owners: the boot claims (`claim_for_device`) and audits (`audit`), both in this module's crate path through `owner()`, which is private to `memory`; the rest of the runtime
//! reads through `runtime_memory()`, a shared view with no way to claim, release or write.

use super::guarded_block::{End, GuardedBlock};
use super::refusal::MemoryRefusal;
use super::source::MemorySource;
use core::ptr::{addr_of, addr_of_mut};
use dkrt_abi::dev_addr::DevAddr;
use dkrt_sdk::{ARENA_BYTES, PACKAGE_BYTES};

/// The bytes of the one block the runtime claims: the arena and the package block with their guards.
pub(super) const CLAIM_BYTES: u32 = GuardedBlock::span(ARENA_BYTES as u32) + GuardedBlock::span(PACKAGE_BYTES as u32);

/// Whether the runtime's blocks can be trusted. `Damaged` is entered when a guard check fails (the code is the first broken guard's `MemoryRefusal::code`) and left only by a restart:
/// nothing resets it, because a write that ran off a block may have hit what lies beyond it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum MemoryState {
    Sound,
    Damaged(u32),
}

#[repr(C)]
pub(crate) struct RuntimeMemory {
    arena: GuardedBlock,
    package: GuardedBlock,
    broken: u32,
}

#[no_mangle]
pub static mut DKRT_MEM: RuntimeMemory = RuntimeMemory::unclaimed();

/// The runtime's memory, read-only: the blocks and the first broken guard.
pub(crate) fn runtime_memory() -> &'static RuntimeMemory {
    // SAFETY: the cell is written only through `owner()` (the claim, once, early in the boot task, before any reader asks, and the guard audit, which sets `broken` once); a reader
    // takes plain words, so a read that races the audit sees `broken` one pass late and nothing else.
    unsafe { &*addr_of!(DKRT_MEM) }
}

/// The mutable owner, for the boot's claim and the guard audit only: private to `memory`.
pub(super) unsafe fn owner() -> &'static mut RuntimeMemory {
    &mut *addr_of_mut!(DKRT_MEM)
}

impl RuntimeMemory {
    pub(crate) const fn unclaimed() -> RuntimeMemory {
        RuntimeMemory { arena: GuardedBlock::EMPTY, package: GuardedBlock::EMPTY, broken: 0 }
    }

    /// Claim the arena and the package block from `source`, once. A refusal leaves both blocks empty.
    pub(super) unsafe fn claim<S: MemorySource>(&mut self, source: &mut S) -> Result<(), MemoryRefusal> {
        if self.is_claimed() {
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
        Ok(())
    }

    /// Has a claim succeeded? (Both blocks are empty until one has.)
    fn is_claimed(&self) -> bool {
        !self.arena.base().is_null()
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
    pub(super) unsafe fn check_guards(&mut self) -> Result<(), MemoryRefusal> {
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

    /// `Damaged` once a guard check has failed (the one word `broken` is the state); live module jobs are refused (`reload::Facts`), the health report says so.
    pub(crate) fn state(&self) -> MemoryState {
        if self.broken == 0 {
            MemoryState::Sound
        } else {
            MemoryState::Damaged(self.broken)
        }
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
    pub(super) fn release(&mut self) {
        *self = RuntimeMemory::unclaimed();
    }
}

#[cfg(test)]
mod tests;
