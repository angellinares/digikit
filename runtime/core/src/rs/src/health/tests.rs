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

/// One heap walk's figures reach the boot record, and a walk that finds the free lists corrupt keeps `HEALTH_HEAP_BAD` on every later report, light ones (no walk) included.
#[test]
fn a_bad_heap_walk_keeps_the_flag_on_the_light_reports_after_it() {
    let _g = crate::test_lock::LOCK.lock_with_package().unwrap_or_else(|e| e.into_inner());
    let mut profile = crate::platform::profile();
    profile.has_store = false;
    crate::platform::with_profile(profile, || unsafe {
        heap_sample().clear();
        fake_links::install(1000, 300, 200, false);
        let mut h: DkrtHealth = core::mem::zeroed();
        dkrt_health_light(&mut h, false);
        assert_eq!(h.flags & HEALTH_HEAP_BAD, 0, "nothing walked");
        dkrt_health_light(&mut h, true);
        assert_eq!((h.flags & HEALTH_HEAP_BAD, h.heap_total), (0, 1000), "a sound walk");
        fake_links::set_bad(true);
        dkrt_health_light(&mut h, true);
        assert_ne!(h.flags & HEALTH_HEAP_BAD, 0, "the bad walk");
        fake_links::set_bad(false);
        for walk in [false, false, true, false] {
            let mut later: DkrtHealth = core::mem::zeroed();
            dkrt_health_light(&mut later, walk);
            assert_ne!(later.flags & HEALTH_HEAP_BAD, 0, "walk={walk}: the flag stays for the boot");
        }
        fake_links::remove();
        heap_sample().clear();
    });
}

/// The capacity report reads the heap sample the walks left in the boot record: any number of `dkrt_capacity` calls make no walk, and the HEAP row is the last sample.
#[test]
fn the_capacity_report_makes_no_heap_walk_and_shows_the_last_sample() {
    let _g = crate::test_lock::LOCK.lock_with_package().unwrap_or_else(|e| e.into_inner());
    let mut profile = crate::platform::profile();
    profile.has_store = false;
    crate::platform::with_profile(profile, || unsafe {
        heap_sample().clear();
        crate::boot::info().memory_on_heap = 1;
        fake_links::install(4000, 1000, 600, false);
        let mut h: DkrtHealth = core::mem::zeroed();
        dkrt_health_light(&mut h, true);
        assert_eq!(fake_links::walks(), 1);
        let mut caps = [DkrtCap { kind: 0, limit: 0, used: 0, largest: 0 }; CAP_MAX];
        for _ in 0..5 {
            let n = crate::package::capacity::dkrt_capacity(caps.as_mut_ptr(), CAP_MAX as u32) as usize;
            let heap = caps[..n].iter().find(|c| c.kind == dkrt_sdk::proto::CAPK_HEAP as u32).expect("a HEAP row");
            assert_eq!((heap.limit, heap.used, heap.largest), (4000, 3000, 600));
        }
        assert_eq!(fake_links::walks(), 1, "the report walked nothing");
        fake_links::remove();
        crate::boot::info().memory_on_heap = 0;
        (crate::boot::info().heap_total, crate::boot::info().heap_free, crate::boot::info().heap_largest) = (0, 0, 0);
    });
}

/// The boot's one walk fills the sample (the boot record's heap words), and a heap it finds corrupt is latched for every later report, walked or not.
#[test]
fn the_boot_walk_fills_the_sample_and_any_walk_sets_the_latch() {
    let _g = crate::test_lock::LOCK.lock_with_package().unwrap_or_else(|e| e.into_inner());
    let mut profile = crate::platform::profile();
    profile.has_store = false;
    crate::platform::with_profile(profile, || unsafe {
        heap_sample().clear();
        fake_links::install(8000, 5000, 2000, true);
        sample_heap_at_boot();
        assert_eq!(fake_links::walks(), 1);
        let b = crate::boot::info();
        assert_eq!((b.heap_total, b.heap_free, b.heap_largest), (8000, 5000, 2000));
        fake_links::set_bad(false);
        let mut h: DkrtHealth = core::mem::zeroed();
        dkrt_health_light(&mut h, false);
        assert_ne!(h.flags & HEALTH_HEAP_BAD, 0, "latched by the boot walk");
        // a display refresh is a walk too: it latches a heap that went bad later
        heap_sample().clear();
        fake_links::set_clock(Some(10_000));
        dkrt_heap_refresh();
        assert_eq!(heap_sample().bad(), false);
        fake_links::set_bad(true);
        fake_links::set_clock(Some(20_000));
        dkrt_heap_refresh();
        assert!(heap_sample().bad());
        fake_links::remove_clock();
        fake_links::remove();
        heap_sample().clear();
        (b.heap_total, b.heap_free, b.heap_largest) = (0, 0, 0);
    });
}

/// A display refresh walks at most twice a second (750 blocks of 1500 a second), counted from the latest walk of anyone, and always when there is no counter.
#[test]
fn a_display_refresh_walks_at_most_twice_a_second() {
    let _g = crate::test_lock::LOCK.lock_with_package().unwrap_or_else(|e| e.into_inner());
    let mut profile = crate::platform::profile();
    profile.has_store = false;
    crate::platform::with_profile(profile, || unsafe {
        heap_sample().clear();
        fake_links::install(8000, 5000, 2000, false);
        fake_links::set_clock(Some(1_000));
        dkrt_heap_refresh();
        assert_eq!(fake_links::walks(), 1, "the first");
        for now in [1_001, 1_300, 1_749] {
            fake_links::set_clock(Some(now));
            dkrt_heap_refresh();
        }
        assert_eq!(fake_links::walks(), 1, "less than half a second after the walk");
        fake_links::set_clock(Some(1_750));
        dkrt_heap_refresh();
        assert_eq!(fake_links::walks(), 2, "half a second after it");
        // the watch's walk counts as the latest too
        fake_links::set_clock(Some(2_000));
        let mut h: DkrtHealth = core::mem::zeroed();
        dkrt_health_light(&mut h, true);
        assert_eq!(fake_links::walks(), 3);
        fake_links::set_clock(Some(2_500));
        dkrt_heap_refresh();
        assert_eq!(fake_links::walks(), 3, "kept after the watch's walk");
        // no counter: no rate to keep
        fake_links::set_clock(None);
        dkrt_heap_refresh();
        dkrt_heap_refresh();
        assert_eq!(fake_links::walks(), 5);
        fake_links::remove_clock();
        fake_links::remove();
        heap_sample().clear();
        (crate::boot::info().heap_total, crate::boot::info().heap_free, crate::boot::info().heap_largest) = (0, 0, 0);
    });
}
