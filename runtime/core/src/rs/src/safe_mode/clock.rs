//! A boot-stability interval measured by the device's free-running main CPU timer.

use core::ptr::read_volatile;

// The persisted stability interval is in nominal audio blocks (32 frames at 48 kHz).
const BLOCKS_PER_SECOND: u32 = 1500;

#[derive(Clone, Copy)]
pub(super) struct Clock {
    register: *const u32,
    last: u32,
    remaining: u64,
}

impl Clock {
    /// The register must stay readable for the boot. A missing or unusable clock leaves the caller on its fallback.
    pub(super) unsafe fn start(register: *const u32, hz: u32, period: u32) -> Option<Self> {
        let ticks_per_block = hz / BLOCKS_PER_SECOND;
        if register.is_null() || ticks_per_block == 0 {
            return None;
        }
        Some(Self {
            register,
            last: read_volatile(register),
            remaining: u64::from(ticks_per_block) * u64::from(period),
        })
    }

    /// The UI task samples more often than the register wraps. Use successive deltas so longer intervals also work.
    pub(super) unsafe fn advance(&mut self) -> bool {
        let now = read_volatile(self.register);
        self.remaining = self
            .remaining
            .saturating_sub(u64::from(now.wrapping_sub(self.last)));
        self.last = now;
        self.remaining == 0
    }
}
