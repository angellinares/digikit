//! The menu owner table of core/ui: record, detach all menus of an owner (close, cut, unlink from the others, retire), a full table, a second detach.
use dkui_host::session;
use std::ffi::c_int;

extern "C" {
    fn mo_reset();
    fn mo_slots() -> c_int;
    fn mo_record(menu: c_int, owner: usize) -> c_int;
    fn mo_record_null(owner: usize) -> c_int;
    fn mo_has_room() -> c_int;
    fn mo_used() -> u32;
    fn mo_detach(owner: usize) -> u32;
    fn mo_set_open(menu: c_int);
    fn mo_link(from: c_int, to: c_int);
    fn mo_open(menu: c_int) -> c_int;
    fn mo_cut(menu: c_int) -> c_int;
    fn mo_cuts(menu: c_int) -> c_int;
    fn mo_linked(menu: c_int) -> c_int;
    fn mo_retires() -> c_int;
    fn mo_retire_owner() -> usize;
    fn mo_reset_without_release();
    fn mo_set_idle(menu: c_int, idle: c_int);
    fn mo_sweep() -> u32;
    fn mo_pending() -> u32;
    fn mo_released(menu: c_int) -> c_int;
    fn mo_release_owner() -> usize;
    fn mo_pending_slots() -> c_int;
    fn mo_leaks() -> c_int;
    fn mo_stucks() -> c_int;
    fn mo_stuck_polls() -> c_int;
    fn mo_order_n() -> c_int;
    fn mo_order(i: c_int) -> c_int;
}

fn fresh() -> std::sync::MutexGuard<'static, ()> {
    let g = session();
    unsafe { mo_reset() };
    g
}

#[test]
fn detaching_an_owner_closes_and_cuts_its_menus_and_leaves_the_others() {
    let _g = fresh();
    unsafe {
        assert_eq!(mo_record(0, 1), 0);
        assert_eq!(mo_record(1, 1), 0);
        assert_eq!(mo_record(2, 2), 0);
        mo_set_open(0);
        mo_set_open(2);
        assert_eq!(mo_detach(1), 2);
        assert_eq!((mo_cut(0), mo_cut(1), mo_cut(2)), (1, 1, 0));
        assert_eq!(
            (mo_open(0), mo_open(2)),
            (0, 1),
            "only the open menu of the owner is closed"
        );
        assert_eq!(mo_used(), 1);
        assert_eq!(
            (mo_retires(), mo_retire_owner()),
            (2, 1),
            "each menu is told once, with its owner"
        );
    }
}

#[test]
fn a_submenu_row_of_a_live_menu_to_a_detached_menu_is_unlinked() {
    let _g = fresh();
    unsafe {
        mo_record(0, 1); // the owner's menu
        mo_record(1, 2); // a menu of another owner that opens it
        mo_record(2, 2);
        mo_link(1, 0);
        mo_link(2, 1);
        mo_detach(1);
        assert_eq!(
            mo_linked(1),
            0,
            "the row that opened the detached menu opens nothing"
        );
        assert_eq!(mo_linked(2), 1, "a row to a live menu stays");
    }
}

#[test]
fn the_calls_come_in_order_and_a_menu_is_cut_before_any_row_is_cleaned() {
    let _g = fresh();
    unsafe {
        mo_record(0, 1);
        mo_record(1, 1);
        mo_record(2, 2);
        mo_detach(1);
        let calls: Vec<c_int> = (0..mo_order_n()).map(|i| mo_order(i)).collect();
        // close and cut of both menus, then for each: one unlink per remaining live menu, and the retire (no release at detach)
        assert_eq!(calls, [1, 2, 1, 2, 3, 4, 3, 4]);
    }
}

#[test]
fn a_second_detach_and_an_unknown_owner_do_nothing() {
    let _g = fresh();
    unsafe {
        mo_record(0, 1);
        assert_eq!(mo_detach(1), 1);
        assert_eq!(mo_detach(1), 0);
        assert_eq!(mo_detach(9), 0);
        assert_eq!(mo_detach(0), 0, "owner 0 is nobody's");
        assert_eq!((mo_cuts(0), mo_retires()), (1, 1));
    }
}

#[test]
fn a_full_table_refuses_and_a_detach_gives_the_slots_back() {
    let _g = fresh();
    unsafe {
        let n = mo_slots();
        for i in 0..n {
            assert_eq!(mo_record(i, 1), 0, "slot {i}");
        }
        assert_eq!(mo_has_room(), 0);
        assert_eq!(mo_record(n, 1), -1);
        assert_eq!(mo_detach(1), n as u32);
        assert_eq!(mo_has_room(), 1);
        assert_eq!(mo_record(n, 2), 0);
    }
}

#[test]
fn nothing_is_recorded_without_a_menu_or_an_owner_and_twice_keeps_the_first_owner() {
    let _g = fresh();
    unsafe {
        assert_eq!(mo_record_null(1), -1);
        assert_eq!(mo_record(0, 0), -1);
        assert_eq!(mo_record(0, 1), 0);
        assert_eq!(mo_record(0, 2), 0);
        assert_eq!(mo_used(), 1);
        assert_eq!(mo_detach(2), 0);
        assert_eq!(mo_detach(1), 1);
    }
}

#[test]
fn a_retired_menu_is_released_only_when_its_view_is_idle_and_once() {
    let _g = fresh();
    unsafe {
        mo_record(0, 7);
        mo_record(1, 7);
        mo_detach(7);
        assert_eq!(mo_pending(), 2, "retire queues both menus");
        assert_eq!(mo_released(0) + mo_released(1), 0);
        mo_set_idle(0, 1);
        assert_eq!(mo_sweep(), 1, "only the menu the firmware let go of");
        assert_eq!((mo_released(0), mo_released(1)), (1, 0));
        assert_eq!(mo_release_owner(), 7);
        assert_eq!(mo_sweep(), 0, "a released menu is not released again");
        assert_eq!(mo_pending(), 1);
        mo_set_idle(1, 1);
        assert_eq!(mo_sweep(), 1);
        assert_eq!(mo_pending(), 0);
        assert_eq!((mo_released(0), mo_released(1)), (1, 1));
        assert_eq!(mo_sweep(), 0);
    }
}

#[test]
fn a_menu_that_was_never_opened_is_released_on_the_first_sweep() {
    let _g = fresh();
    unsafe {
        mo_record(0, 1);
        mo_set_idle(0, 1); // use count already 1
        mo_detach(1);
        assert_eq!(mo_sweep(), 1);
        assert_eq!(mo_released(0), 1);
    }
}

#[test]
fn a_menu_waits_without_a_timeout_for_the_view_to_let_go() {
    let _g = fresh();
    unsafe {
        mo_record(0, 1);
        mo_detach(1);
        for _ in 0..10_000 {
            assert_eq!(mo_sweep(), 0);
        }
        assert_eq!(mo_pending(), 1);
        mo_set_idle(0, 1);
        assert_eq!(mo_sweep(), 1);
    }
}

#[test]
fn a_table_without_release_only_tells_and_leaves_the_menu() {
    let _g = fresh();
    unsafe {
        mo_reset_without_release();
        mo_record(0, 1);
        mo_set_idle(0, 1);
        assert_eq!(mo_detach(1), 1);
        assert_eq!((mo_retires(), mo_pending()), (1, 0));
        assert_eq!(mo_sweep(), 0);
        assert_eq!(
            mo_released(0),
            0,
            "the old behaviour: the menu stays in the heap"
        );
        assert_eq!(
            mo_leaks(),
            1,
            "a port that cannot release says the menu is left"
        );
    }
}

#[test]
fn a_full_pending_list_leaves_the_extra_menu_told_but_unqueued() {
    let _g = fresh();
    unsafe {
        let cap = mo_pending_slots();
        let slots = mo_slots();
        // 64 fake menus exist: fill the pending list by detaching slot-sized batches (each batch is pending, none idle)
        let mut owner = 1usize;
        let mut queued = 0;
        while queued + slots <= cap {
            for i in 0..slots {
                mo_record(i, owner);
            }
            assert_eq!(mo_detach(owner), slots as u32);
            queued += slots;
            owner += 1;
        }
        assert_eq!(mo_pending() as i32, queued);
        let left = cap - queued;
        for i in 0..slots {
            mo_record(i, owner);
        }
        assert_eq!(mo_detach(owner), slots as u32);
        assert_eq!(
            mo_pending() as i32,
            cap,
            "the list is full, the rest are only told"
        );
        assert_eq!(
            mo_retires(),
            cap + slots,
            "every menu of the overflow batch is told"
        );
        assert_eq!(
            mo_leaks(),
            slots,
            "each menu of the overflow batch says it is left in the heap"
        );
        for i in 0..slots {
            mo_set_idle(i, 1);
        }
        assert_eq!(mo_sweep() as i32, cap, "only the queued menus are released");
        assert_eq!(mo_sweep(), 0, "a leaked menu is never released later");
        assert_eq!(mo_pending(), 0);
    }
}

#[test]
fn a_menu_that_stays_busy_is_reported_stuck_once() {
    let _g = fresh();
    unsafe {
        mo_record(0, 1);
        assert_eq!(mo_detach(1), 1);
        for _ in 0..mo_stuck_polls() + 10 {
            assert_eq!(mo_sweep(), 0);
        }
        assert_eq!(mo_stucks(), 1, "told once, at the poll limit");
        assert_eq!(mo_pending(), 1, "it keeps waiting");
        mo_set_idle(0, 1);
        assert_eq!(mo_sweep(), 1, "released when it lets go");
    }
}
