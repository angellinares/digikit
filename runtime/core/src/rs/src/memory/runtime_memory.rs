//! `RuntimeMemory`: the owner of the runtime's arena and system package block.
//!
//! It owns one `MemorySource` (chosen once at boot from the device file's `[memory] runtime_buffers`, `DeviceSource`) and asks it for each block as the boot needs it: `claim_arena`
//! at boot, `claim_package(need)` when stage 1 has read the package's header, so the package block is as long as the package needs (a static reserve gives its fixed block, a
//! heap one of the package's own size). Each block lies between two guards (`[guard][block][guard]`); `arena()` and `package()` give a block's device address and length;
//! `check_guards` finds a write that ran off either block. A block that is not claimed (before its claim, or after a refused one) is empty (null, 0): an empty arena runs the boot
//! core-only, and an empty package block leaves the package no room (`stage1`), with the arena whole either way. `RuntimeMemory` never asks which kind of source it has.
//!
//! The state is one `repr(C)` cell, `DKRT_MEM`, that host tools read by symbol: the arena's base and length, then the package's base and length, then `broken` (0, or the
//! `MemoryRefusal::code` of the first broken guard that `check_guards` found), all device addresses and byte counts (the offsets are the `[cell]` table of
//! `runtime/core/memory.toml`, which the tools read and a test checks against the struct); the source follows them and is private. The cell holds the claimed addresses wherever
//! the source put them, so a tool needs no link-time symbol of a buffer. A block is claimed when it is not empty: there is no separate flag.
//!
//! Owners: the boot claims (`claim_for_device`, and stage 1's placer through `boot_memory()`) and audits (`audit`); the rest of the runtime reads through `runtime_memory()`, a
//! shared view with no way to claim, release or write. The length of the package block has one writer, `claim_package`, which sets the cell and `DkrtBootInfo.package_block_bytes`
//! together: they are views of what this owner holds.

use super::device_source::DeviceSource;
use super::guarded_block::{End, GuardedBlock};
use super::refusal::MemoryRefusal;
use super::source::{Block, MemorySource, Span};
use core::ptr::{addr_of, addr_of_mut};
use dkrt_abi::dev_addr::DevAddr;
use dkrt_sdk::{DkrtBootInfo, ARENA_BYTES};

/// Whether the runtime's blocks can be trusted. `Damaged` is entered when a guard check fails (the code is the first broken guard's `MemoryRefusal::code`) and left only by a restart:
/// nothing resets it, because a write that ran off a block may have hit what lies beyond it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum MemoryState {
    Sound,
    Damaged(u32),
}

#[repr(C)]
pub struct RuntimeMemory<S: MemorySource> {
    arena: GuardedBlock,
    package: GuardedBlock,
    broken: u32,
    source: S,
}

/// The runtime's memory over the source of the device it runs on.
pub type DeviceMemory = RuntimeMemory<DeviceSource>;

#[no_mangle]
pub static mut DKRT_MEM: DeviceMemory = RuntimeMemory::new(DeviceSource::LINKED);

/// The runtime's memory, read-only: the blocks and the first broken guard.
pub(crate) fn runtime_memory() -> &'static DeviceMemory {
    // SAFETY: the cell is written only through `boot_memory()` (the claims, early in the boot task, before any reader asks, and the guard audit, which sets `broken` once); a reader
    // takes plain words, so a read that races the audit sees `broken` one pass late and nothing else.
    unsafe { &*addr_of!(DKRT_MEM) }
}

/// The mutable owner, for the boot's claims, stage 1's placer (which the boot hands it) and the guard audit only.
pub(crate) unsafe fn boot_memory() -> &'static mut DeviceMemory {
    &mut *addr_of_mut!(DKRT_MEM)
}

impl<S: MemorySource> RuntimeMemory<S> {
    pub(crate) const fn new(source: S) -> RuntimeMemory<S> {
        RuntimeMemory { arena: GuardedBlock::EMPTY, package: GuardedBlock::EMPTY, broken: 0, source }
    }

    /// Take `source` as the one to claim from. Before the arena's claim only: the source of a claimed memory stays.
    pub(super) fn choose_source(&mut self, source: S) {
        if !self.is_claimed() {
            self.source = source;
        }
    }

    /// Claim the arena from the source, once (the boot). A refusal leaves it empty.
    pub(crate) unsafe fn claim_arena(&mut self) -> Result<(), MemoryRefusal> {
        if self.is_claimed() {
            return Err(MemoryRefusal::AlreadyClaimed);
        }
        let span = Self::fit(&mut self.source, Block::Arena, GuardedBlock::span(ARENA_BYTES as u32))?;
        crate::boot::info().memory_on_heap = self.source.on_firmware_heap() as u32;
        let arena = GuardedBlock::within(span.base, ARENA_BYTES as u32);
        arena.seal();
        self.arena = arena;
        Ok(())
    }

    /// Claim the package block for a package that needs `need` bytes placed, once per boot: the source is asked for `need` rounded up to 16 bytes with the two guards, and the
    /// block is what it gave between them (a static reserve gives its fixed block, a heap the rounded need). A refusal leaves the package block empty and the arena as it is. The
    /// block's length is published here, in the one place that sets it: the cell (this struct) and `DkrtBootInfo.package_block_bytes`, which the capacity report reads.
    pub(crate) unsafe fn claim_package(&mut self, need: u32) -> Result<&GuardedBlock, MemoryRefusal> {
        if !self.package.base().is_null() {
            return Err(MemoryRefusal::AlreadyClaimed);
        }
        // a refused arena leaves both blocks empty (the boot is core-only): the package block is claimed after the arena, never beside a missing one
        if !self.is_claimed() {
            return Err(MemoryRefusal::NoArena);
        }
        let len = need.checked_add(15).ok_or(MemoryRefusal::NoBlock)? & !15;
        let span = Self::fit(&mut self.source, Block::Package, GuardedBlock::span(len))?;
        let package = GuardedBlock::within(span.base, span.len - 2 * GuardedBlock::GUARD);
        package.seal();
        self.package = package;
        crate::boot::info().package_block_bytes = package.len();
        Ok(&self.package)
    }

    /// A span of at least `bytes` from `source` for `block` that is not null and is 16-byte aligned.
    unsafe fn fit(source: &mut S, block: Block, bytes: u32) -> Result<Span, MemoryRefusal> {
        let span = source.claim(block, bytes).ok_or(MemoryRefusal::NoBlock)?;
        if span.base.is_null() || span.len < bytes || span.base.get() & 15 != 0 {
            return Err(MemoryRefusal::UnfitBlock);
        }
        Ok(span)
    }

    /// Has the arena been claimed? (Both blocks are empty until their claim.)
    fn is_claimed(&self) -> bool {
        !self.arena.base().is_null()
    }

    /// The module arena: its device address and its length (null and 0 before a claim).
    pub(crate) fn arena(&self) -> (DevAddr, u32) {
        (self.arena.base(), self.arena.len())
    }

    /// The system package block: its device address and its length (null and 0 before its claim).
    pub(crate) fn package(&self) -> (DevAddr, u32) {
        (self.package.base(), self.package.len())
    }

    /// The system package block, `None` before its claim.
    #[cfg(test)]
    pub(crate) fn package_block(&self) -> Option<&GuardedBlock> {
        if self.package.base().is_null() {
            None
        } else {
            Some(&self.package)
        }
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

    /// Back to unclaimed over `source`, for a host test that claims again.
    #[cfg(test)]
    pub(super) fn release(&mut self, source: S) {
        *self = RuntimeMemory::new(source);
        // SAFETY: a host test, which holds the boot info as the claims do
        unsafe {
            crate::boot::info().package_block_bytes = 0;
            crate::boot::info().memory_on_heap = 0;
        }
    }
}

#[cfg(test)]
mod tests;
