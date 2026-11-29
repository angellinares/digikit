//! `MemoryRefusal`: why `RuntimeMemory` has no block, or why a guard check failed. The boot logs `code`.

/// A named refusal. The discriminant is the value logged with the event (`code`); no `match` on it (a dense `match` is a jump table, which is not ColdFire code).
#[repr(u32)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MemoryRefusal {
    /// The source had no block (the firmware's heap answered NULL, or the reserve is too small).
    NoBlock = 1,
    /// The block the source gave is shorter than asked, null or not 16-byte aligned.
    UnfitBlock = 2,
    /// `claim` ran twice: the blocks are claimed once at boot.
    AlreadyClaimed = 3,
    /// A write ran off the start of the arena.
    ArenaUnderrun = 4,
    /// A write ran off the end of the arena.
    ArenaOverrun = 5,
    /// A write ran off the start of the package block.
    PackageUnderrun = 6,
    /// A write ran off the end of the package block.
    PackageOverrun = 7,
}

impl MemoryRefusal {
    /// The value of the log event and of the refusal in reports.
    pub fn code(self) -> u32 {
        self as u32
    }
}
