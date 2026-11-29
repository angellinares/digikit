//! The health report as the package reads it: the resident core's `dkrt_health`, whose figures (the firmware heap among them) are the one source of the capacity report's HEAP row.
use super::table;
use dkrt_sdk::DkrtHealth;

/// Ask the health owner for a current heap sample before a display (`dkrt_heap_refresh`: a walk, at most twice a second). The capacity report's HEAP row then shows it. Task context.
#[inline(always)]
pub(crate) unsafe fn refresh_heap_sample() {
    (table().exports.heap_refresh)()
}

/// Fill `out` with the resident core's health report (`dkrt_health`: it walks the firmware heap, so ask about twice a second at most). Task context.
#[inline(always)]
pub(crate) unsafe fn report(out: &mut DkrtHealth) {
    (table().exports.health)(out)
}
