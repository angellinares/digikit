use super::*;

fn report(flags: u32, free: u32, largest: u32) -> DkrtHealth {
    let mut h: DkrtHealth = unsafe { core::mem::zeroed() };
    h.flags = flags;
    h.heap_free = free;
    h.heap_largest = largest;
    h
}

#[test]
fn the_heap_import_returns_the_walks_free_and_largest_bytes() {
    assert_eq!(heap_words(&report(HEALTH_HEAP, 3_000_000, 1_200_000)), Some([0, 3_000_000, 1_200_000]));
}

#[test]
fn a_cut_or_corrupt_walk_sets_its_flag_bit() {
    assert_eq!(heap_words(&report(HEALTH_HEAP | HEALTH_HEAP_CUT, 5, 4)).unwrap()[0], HEAP_CUT);
    assert_eq!(heap_words(&report(HEALTH_HEAP | HEALTH_HEAP_BAD, 5, 4)).unwrap()[0], HEAP_BAD);
    assert_eq!(heap_words(&report(HEALTH_HEAP | HEALTH_HEAP_CUT | HEALTH_HEAP_BAD, 5, 4)).unwrap()[0], HEAP_CUT | HEAP_BAD);
}

#[test]
fn a_report_without_heap_figures_gives_nothing() {
    assert_eq!(heap_words(&report(HEALTH_MODULE, 9, 9)), None);
}

#[test]
fn the_import_answers_not_found_without_core_health_and_leaves_out_alone() {
    // the host fixture has no core/health (its links answer nothing)
    let _g = crate::fake_platform::test_arena::TestArena::lock();
    let mut profile = crate::platform::profile();
    profile.has_store = false; // the fixture has no store area for the report's store total
    let mut out = [0xdead_beefu32; 3];
    let r = crate::platform::with_profile(profile, || unsafe { debug_heap(out.as_mut_ptr()) });
    assert_eq!(r, E_NOT_FOUND);
    assert_eq!(out, [0xdead_beef; 3]);
}
