//! core/ui's unload dispatcher (tests/c/owner_unload.c compiles owner_unload.c over fakes): one observer is registered however many owners open a handle, the handle names
//! the owner, and when an owner unloads every owner of state drops what it holds, in the order that keeps a view from outliving what it draws on.
use dkui_host::session;
use std::ffi::c_int;

extern "C" {
    fn ou_reset();
    fn ou_open(owner: c_int, status: *mut i32) -> usize;
    fn ou_observers() -> c_int;
    fn ou_menu_inits() -> c_int;
    fn ou_gone(owner: u32);
    fn ou_n_calls() -> c_int;
    fn ou_call(i: c_int) -> c_int;
    fn ou_key(i: c_int) -> usize;
    fn ou_set_detached(n: u32);
    fn ou_poll_starts() -> c_int;
}

const ROWS: c_int = 1;
const DIALOG: c_int = 2;
const VIEWS: c_int = 3;
const MENUS: c_int = 4;
const TICKS: c_int = 5;
const DEFER: c_int = 6;
const TEXT: c_int = 7;

#[test]
fn an_owner_that_unloads_is_dropped_from_every_owner_of_state_in_order() {
    let _g = session();
    unsafe {
        ou_reset();
        let mut status = 0;
        assert_eq!(
            ou_open(4, &mut status),
            5,
            "the handle is the owner id plus one"
        );
        assert_eq!(status, 0);
        ou_gone(4);
        let order: Vec<(c_int, usize)> =
            (0..ou_n_calls()).map(|i| (ou_call(i), ou_key(i))).collect();
        assert_eq!(
            order,
            [ROWS, DIALOG, VIEWS, MENUS, TICKS, DEFER, TEXT].map(|w| (w, 5)),
            "rows, dialogs, views, menus, ticks, queued actions, text input; all by the handle"
        );
    }
}

#[test]
fn the_observer_is_registered_once_for_every_owner() {
    let _g = session();
    unsafe {
        let mut status = 0;
        ou_open(1, &mut status);
        ou_open(2, &mut status);
        assert_eq!(ou_observers(), 1);
        assert_eq!(ou_menu_inits(), 1, "the menu table is set up once too");
    }
}

#[test]
fn a_record_with_no_owner_gets_no_handle() {
    let _g = session();
    unsafe {
        let mut status = 0;
        let h = ou_open(-1, &mut status);
        assert_eq!((h, status < 0), (0, true));
    }
}

#[test]
fn the_poll_starts_for_the_release_of_retired_menus_only_when_a_menu_was_detached() {
    let _g = session();
    unsafe {
        ou_reset();
        let mut status = 0;
        ou_open(1, &mut status); // registers the observer
        ou_gone(1);
        assert_eq!(ou_poll_starts(), 0, "no menu, nothing to release");
        ou_set_detached(2);
        ou_gone(1);
        assert_eq!(ou_poll_starts(), 1);
    }
}
