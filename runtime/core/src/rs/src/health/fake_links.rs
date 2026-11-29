//! A stand-in for core/health's links in host tests: a fixed measurement and a heap walk that counts its calls.
use super::HealthRaw;
use super::{RAW_HEAP, RAW_MAGIC};
use std::cell::Cell;

thread_local! {
    static WALKS: Cell<u32> = const { Cell::new(0) };
    static FAKE: Cell<Option<[u32; 4]>> = const { Cell::new(None) };
    static CLOCK: Cell<Option<Option<u32>>> = const { Cell::new(None) };
}

/// Install a heap of `total`, `free` and `largest` bytes (`bad`: its free lists look corrupt) for the thread, and reset the walk count.
pub(super) fn install(total: u32, free: u32, largest: u32, bad: bool) {
    WALKS.with(|w| w.set(0));
    FAKE.with(|f| f.set(Some([total, free, largest, bad as u32])));
}

/// Remove the fake: the links answer nothing again.
pub(super) fn remove() {
    FAKE.with(|f| f.set(None));
}

/// How many heap walks ran since `install`.
pub(super) fn walks() -> u32 {
    WALKS.with(|w| w.get())
}

/// A change of the heap between walks.
pub(super) fn set_bad(bad: bool) {
    FAKE.with(|f| f.set(f.get().map(|v| [v[0], v[1], v[2], bad as u32])));
}

pub(super) fn read(r: &mut HealthRaw) -> Option<bool> {
    FAKE.with(|f| f.get()).map(|_| {
        r.magic = RAW_MAGIC;
        true
    })
}

pub(super) fn walk(r: &mut HealthRaw) -> Option<bool> {
    let v = FAKE.with(|f| f.get())?;
    WALKS.with(|w| w.set(w.get() + 1));
    r.flags = RAW_HEAP | if v[3] != 0 { super::RAW_BAD } else { 0 };
    r.heap_total = v[0];
    r.heap_free = v[1];
    r.heap_largest = v[2];
    Some(true)
}

/// Set the block counter the walks are timed by (`None`: no counter); `remove_clock` restores the platform's.
pub(super) fn set_clock(now: Option<u32>) {
    CLOCK.with(|c| c.set(Some(now)));
}

pub(super) fn remove_clock() {
    CLOCK.with(|c| c.set(None));
}

pub(super) fn clock() -> Option<Option<u32>> {
    CLOCK.with(|c| c.get())
}
