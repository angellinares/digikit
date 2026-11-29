//! The resident core's health report, as far as the package reads it.
use super::table;
use dkrt_sdk::{DkrtHealth, HEALTH_MEMORY_DAMAGED};

/// Does the report say the runtime's own memory is damaged? Only a restart clears it.
pub(crate) unsafe fn memory_damaged() -> bool {
    let mut h = core::mem::MaybeUninit::<DkrtHealth>::zeroed().assume_init();
    (table().exports.health)(&mut h);
    h.flags & HEALTH_MEMORY_DAMAGED != 0
}
