//! core/ui's detach of a module's menus on the real menu files (tests/c/menu_detach.c includes them over counted fakes of the firmware): after the owner is gone, nothing that the
//! firmware's items and views can still call on the menu reaches the module's callbacks, and the open menu was closed.
use dkui_host::session;
use std::ffi::c_int;

extern "C" {
    fn dt_reset();
    fn dt_new(i: c_int, owner: usize, sub: c_int);
    fn dt_set_open(i: c_int);
    fn dt_is_open(i: c_int) -> c_int;
    fn dt_detach(owner: usize) -> u32;
    fn dt_run(i: c_int, row: c_int);
    fn dt_adjust(i: c_int, row: c_int, delta: c_int);
    fn dt_draw(i: c_int, row: c_int);
    fn dt_refill(i: c_int);
    fn dt_ui_open(i: c_int) -> c_int;
    fn dt_key(i: c_int, key_index: c_int, release: c_int) -> u32;
    fn dt_paint(i: c_int);
    fn dt_rows(i: c_int) -> c_int;
    fn dt_has_desc(i: c_int) -> c_int;
    fn dt_has_sub(i: c_int, row: c_int) -> c_int;
    fn dt_value_a() -> c_int;
    fn dt_value_b() -> c_int;
    fn dt_actions() -> c_int;
    fn dt_changes() -> c_int;
    fn dt_backs() -> c_int;
    fn dt_fills() -> c_int;
    fn dt_closes() -> c_int;
    fn dt_draw_boxes() -> c_int;
    fn dt_clears() -> c_int;
    fn dt_pushes() -> c_int;
    fn dt_stock_keys() -> c_int;
    fn dt_stock_paints() -> c_int;
    fn dt_events() -> c_int;
    fn dt_event(i: c_int, word: c_int) -> u32;
}

const ROW_SUBMENU: c_int = 3;
const KEY_NO: c_int = 2;
/// DK_LOG_MENU (sdk/include/dk/gen/log_kinds.h) and its action "the owner of a menu unloaded".
const DK_LOG_MENU: u32 = 8;
const MENU_DETACHED: u32 = 2;

fn fresh() -> std::sync::MutexGuard<'static, ()> {
    let g = session();
    unsafe { dt_reset() };
    g
}

/// Every entry point of the firmware's items and views, on menu `i`.
unsafe fn poke_all(i: c_int) {
    for row in 0..4 {
        dt_run(i, row);
        dt_adjust(i, row, 1);
        dt_draw(i, row);
    }
    dt_refill(i);
}

#[test]
fn a_live_menu_reaches_its_module_through_every_entry_point() {
    let _g = fresh();
    unsafe {
        dt_new(0, 1, -1);
        poke_all(0);
        assert_eq!(dt_actions(), 1, "the action row ran");
        assert_eq!(dt_changes(), 2, "the toggle flipped and the value moved");
        assert_eq!((dt_value_a(), dt_value_b()), (0, 4));
        assert_eq!(dt_draw_boxes(), 2, "the toggle and the value row drew");
        assert_eq!(dt_fills(), 1, "refill ran the descriptor's fill");
        assert_eq!(
            dt_key(0, KEY_NO, 1),
            1,
            "the descriptor's back callback ran"
        );
        assert_eq!(dt_backs(), 1);
        assert_eq!(dt_stock_keys(), 0);
    }
}

#[test]
fn a_detached_open_menu_is_closed_and_nothing_reaches_the_module() {
    let _g = fresh();
    unsafe {
        dt_new(0, 1, 1); // the owner's menu with a submenu row to its other menu
        dt_new(1, 1, -1);
        dt_set_open(0);
        assert_eq!(dt_detach(1), 2);
        assert_eq!(dt_is_open(0), 0, "the open menu was closed");
        assert_eq!(dt_closes(), 1, "only the open menu is closed");
        for i in 0..2 {
            assert_eq!(
                (dt_rows(i), dt_has_desc(i)),
                (0, 0),
                "no row and no descriptor is left"
            );
            for row in 0..4 {
                assert_eq!(dt_has_sub(i, row), 0);
            }
        }
        assert_eq!(dt_events(), 2, "each detached menu is told once");
        assert_eq!(
            (dt_event(0, 0), dt_event(0, 1), dt_event(0, 2)),
            (DK_LOG_MENU, MENU_DETACHED, 1),
            "the log kind, the action and the owner handle"
        );

        for i in 0..2 {
            poke_all(i);
            assert_eq!(
                dt_ui_open(i),
                -1,
                "a menu without a descriptor opens nothing"
            );
            assert_eq!(
                dt_key(i, KEY_NO, 1),
                7,
                "the key goes to the stock handler, not to back"
            );
            dt_paint(i);
        }
        assert_eq!(
            (dt_actions(), dt_changes(), dt_backs(), dt_fills()),
            (0, 0, 0, 0),
            "no callback of the module ran"
        );
        assert_eq!(
            (dt_value_a(), dt_value_b()),
            (1, 3),
            "no value of the module was written"
        );
        assert_eq!((dt_draw_boxes(), dt_clears(), dt_pushes()), (0, 0, 0));
        assert_eq!((dt_stock_keys(), dt_stock_paints()), (2, 2));
    }
}

#[test]
fn the_submenu_row_of_another_owners_menu_is_unlinked() {
    let _g = fresh();
    unsafe {
        dt_new(0, 1, -1); // owner 1's menu
        dt_new(1, 2, 0); // owner 2's menu has a submenu row to it
        assert_eq!(dt_has_sub(1, ROW_SUBMENU), 1);
        assert_eq!(dt_detach(1), 1);
        assert_eq!(
            dt_has_sub(1, ROW_SUBMENU),
            0,
            "the row of the live menu opens nothing now"
        );
        assert_eq!(dt_rows(1), 4, "the live menu keeps its rows");
        dt_run(1, ROW_SUBMENU);
        assert_eq!(dt_pushes(), 0);
    }
}

#[test]
fn a_core_menus_submenu_row_keeps_its_pointer_and_opens_nothing() {
    let _g = fresh();
    unsafe {
        dt_new(0, 1, -1); // owner 1's menu
        dt_new(1, 0, 0); // a core menu (not recorded) with a submenu row to it
        assert_eq!(dt_detach(1), 1);
        assert_eq!(
            dt_has_sub(1, ROW_SUBMENU),
            1,
            "unlink walks the recorded menus only"
        );
        dt_run(1, ROW_SUBMENU);
        assert_eq!(
            dt_ui_open(0),
            -1,
            "the detached menu has no descriptor: ui_open refuses it"
        );
        assert_eq!(dt_pushes(), 0, "nothing was pushed on the view stack");
        assert_eq!(dt_fills(), 0);
    }
}
