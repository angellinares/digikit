//! The menu owner table of core/ui: record, detach all menus of an owner (close, cut, unlink from the others, tell once), a full table, a second detach.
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
    fn mo_leaks() -> c_int;
    fn mo_leak_owner() -> usize;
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
            (mo_leaks(), mo_leak_owner()),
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
        // close and cut of both menus, then for each: one unlink per remaining live menu, and the leak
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
        assert_eq!((mo_cuts(0), mo_leaks()), (1, 1));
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
