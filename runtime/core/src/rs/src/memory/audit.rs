//! The guard audit: `RuntimeMemory::check_guards` at the points where module code has just run (after the boot's loads, once per UI pass), reported once. A damaged state is published
//! in `DkrtBootInfo.memory_damaged`, the word the system package reads before a live job.

use super::runtime_memory::{boot_memory, runtime_memory};

/// Check the guards of the arena and the package block; the first broken one is logged as an error event, once.
pub(crate) unsafe fn audit() {
    let seen = runtime_memory().broken();
    if let Err(refusal) = boot_memory().check_guards() {
        crate::boot::info().memory_damaged = 1;
        if seen == 0 {
            crate::state::log_at(dkrt_sdk::logk::L_ERROR as u32, b"memory guard\0".as_ptr(), refusal.code());
        }
    }
}
