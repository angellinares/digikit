//! The last firmware heap walk of this boot: its figures for the capacity report and whether any walk found the heap corrupt.
use core::ptr::addr_of_mut;

/// What the walks of this boot found. The figures go to `DkrtBootInfo` (`heap_total`, `heap_free`, `heap_largest`), where the package reads them without a walk; the
/// corrupt latch stays here, and `dkrt_health_light` sets `HEALTH_HEAP_BAD` from it on every report, walked or not.
pub(super) struct HeapSample {
    bad: bool,
    /// The block counter at the latest walk; `None` before the first walk or on a device with no counter.
    walked_at: Option<u32>,
}

/// A display refresh walks again only when the latest walk is this many blocks old (1500 blocks a second: half a second, the rate `dkrt_health` asks for at most).
const REFRESH_BLOCKS: u32 = 750;

static mut HEAP_SAMPLE: HeapSample = HeapSample { bad: false, walked_at: None };

/// The one sample of the boot. Task context (the health reports run on the UI or the watch task, never at once).
pub(super) fn heap_sample() -> &'static mut HeapSample {
    // SAFETY: only the health reports touch it, one at a time
    unsafe { &mut *addr_of_mut!(HEAP_SAMPLE) }
}

impl HeapSample {
    /// A walk's figures: published to the boot record, and a corrupt heap is remembered for the rest of the boot.
    pub(super) fn record(&mut self, total: u32, free: u32, largest: u32, bad: bool, at: Option<u32>) {
        // SAFETY: the boot record's heap words have this one writer
        let b = unsafe { crate::boot::info() };
        b.heap_total = total;
        b.heap_free = free;
        b.heap_largest = largest;
        self.bad |= bad;
        self.walked_at = at;
    }

    /// May a display walk again at block count `now`? Yes before any walk, and when either time is unknown.
    pub(super) fn due(&self, now: Option<u32>) -> bool {
        match (self.walked_at, now) {
            (Some(was), Some(now)) => (now.wrapping_sub(was) as i32) >= REFRESH_BLOCKS as i32,
            _ => true,
        }
    }

    /// Has a walk of this boot found the free lists corrupt?
    pub(super) fn bad(&self) -> bool {
        self.bad
    }

    /// Forget the boot's walks (a host test starts clean).
    #[cfg(test)]
    pub(super) fn clear(&mut self) {
        self.bad = false;
        self.walked_at = None;
    }
}
