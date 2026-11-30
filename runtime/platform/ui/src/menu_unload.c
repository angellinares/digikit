/* The menus of an unloading owner (menu_unload.h). The table and its rules are in menu_owners.c (host-tested); these are the calls it makes on the menu objects. */
#include <stddef.h>
#include <dk/gen/imports.h>
#include <dk/gen/log_kinds.h>
#include "dk_fw_mem.h"
#include "dk_fw_string.h"
#include "fw_block.h"
#include "menu.h"
#include "menu_owners.h"
#include "menu_unload.h"

#define UI_MENU_RETIRED                                                                            \
    2 /* DK_LOG_MENU action: the owner of a menu unloaded; the menu was cut off from it and queued for release (arg: the owner handle) */
#define UI_MENU_CAP                                                                                \
    3 /* DK_LOG_MENU action: dk_ui_menu_new refused a menu because UI_MENU_SLOTS menus of unloadable owners exist (said once; arg: the owner handle) */

#define UI_MENU_LEAKED                                                                             \
    5 /* DK_LOG_MENU action: a retired menu is left in the heap for good, no release op or UI_MENU_PENDING menus wait (said once; arg: the owner handle) */
#define UI_MENU_STUCK                                                                              \
    6 /* DK_LOG_MENU action: a retired menu's view is still referenced after UI_MENU_STUCK_POLLS polls (said once; arg: the owner handle) */
#define UI_MENU_RELEASED                                                                           \
    4 /* DK_LOG_MENU action: a retired menu's view and plain allocations were given back (arg: the owner handle) */

static ui_menu_owners g_menu_owners;
static int g_menu_cap_told;
static int g_menu_leak_told;
static int g_menu_stuck_told;

/* A menu cannot be recorded because the table is full: said once, as the other menu events are. */
static void menu_cap_tell(uintptr_t owner)
{
    uint32_t args[5] = {UI_MENU_CAP, (uint32_t)owner, 0, 0, 0};
    if (g_menu_cap_told)
        return;
    g_menu_cap_told = 1;
    dk_log_event(DK_LOG_MENU, 0, args);
}

static void menu_ops_close(void *unused, void *menu)
{
    (void)unused;
    ui_menu_close((dk_ui_menu *)menu);
}

/* Nothing of the module is reachable from the menu or its rows any more: the descriptor is dropped, so no callback of it runs, and every row is dropped, so the firmware's
   items (their std::functions still point at the menu and a row number) find no row to act on or to draw. */
static void cut_rows(dk_ui_menu *m)
{
    for (int i = 0; i < m->n; i++) {
        m->rows[i].fn = 0;
        m->rows[i].ctx = 0;
        m->rows[i].value = 0;
        m->rows[i].sub = 0;
    }
    m->n = 0;
    m->d = 0;
}

static void menu_ops_cut(void *unused, void *menu)
{
    dk_ui_menu *m = (dk_ui_menu *)menu;
    (void)unused;
    if (m->panel)
        cut_rows(m->panel);
    cut_rows(m);
}

static void menu_ops_unlink(void *unused, void *menu, void *gone)
{
    dk_ui_menu *m = (dk_ui_menu *)menu;
    (void)unused;
    for (int i = 0; i < m->n; i++)
        if (m->rows[i].kind == R_SUBMENU && m->rows[i].sub == (dk_ui_menu *)gone)
            m->rows[i].sub = 0; /* the row stays (it is a firmware item) and opens nothing */
}

static void menu_event(uint32_t action, uintptr_t owner)
{
    uint32_t args[5] = {action, (uint32_t)owner, 0, 0, 0};
    dk_log_event(DK_LOG_MENU, 0, args);
}

/* A menu that can never be released: said once, so a leak shows in the log. */
static void menu_ops_leaked(void *unused, uintptr_t owner, void *menu)
{
    (void)unused;
    (void)menu;
    if (g_menu_leak_told)
        return;
    g_menu_leak_told = 1;
    menu_event(UI_MENU_LEAKED, owner);
}

static void menu_ops_stuck(void *unused, uintptr_t owner, void *menu)
{
    (void)unused;
    (void)menu;
    if (g_menu_stuck_told)
        return;
    g_menu_stuck_told = 1;
    menu_event(UI_MENU_STUCK, owner);
}

static void menu_ops_retire(void *unused, uintptr_t owner, void *menu)
{
    (void)unused;
    (void)menu;
    menu_event(UI_MENU_RETIRED, owner);
}

/* The firmware's view stack and its sweep hold the other references: when only ours is left the release frees the view. A menu without a shared_ptr (it was never built) is idle. */
static int menu_ops_idle(void *unused, void *menu)
{
    const dk_ui_menu *m = (const dk_ui_menu *)menu;
    (void)unused;
    return !m->sp || ui_sp_use(m->sp) == 1;
}

static void free_rows(dk_ui_menu *m)
{
    if (m->rows)
        dk_fw_mem_free((uint8_t *)m->rows);
    m->rows = 0;
    m->cap = 0;
    m->n = 0;
}

/* Our reference to the view goes (the view and its MenuItems are destroyed with the last one), then core/ui's own blocks. The menu record stays: a stale submenu row of a core
   menu may still point at it, and with no view, rows and descriptor it opens nothing. */
static void menu_ops_release(void *unused, uintptr_t owner, void *menu)
{
    dk_ui_menu *m = (dk_ui_menu *)menu;
    (void)unused;
    if (m->sp) {
        dk_fw_string_shared_ptr_release(&m->sp->ctl);
        dk_fw_mem_free((uint8_t *)m->sp);
        m->sp = 0;
    }
    m->obj = 0;
    m->font = 0;
    if (m->panel) {
        free_rows(m->panel);
        dk_fw_mem_free((uint8_t *)m->panel);
        m->panel = 0;
    }
    free_rows(m);
    menu_event(UI_MENU_RELEASED, owner);
}

static const ui_menu_ops g_menu_ops = {0,
                                       menu_ops_close,
                                       menu_ops_cut,
                                       menu_ops_unlink,
                                       menu_ops_retire,
                                       menu_ops_idle,
                                       menu_ops_release,
                                       menu_ops_leaked,
                                       menu_ops_stuck};

void ui_menu_unload_init(void)
{
    ui_menu_owners_init(&g_menu_owners, &g_menu_ops);
}

int ui_menu_unload_admit(uintptr_t owner)
{
    if (ui_menu_owners_has_room(&g_menu_owners))
        return 1;
    menu_cap_tell(owner);
    return 0;
}

void ui_menu_unload_record(void *menu, uintptr_t owner)
{
    ui_menu_owners_record(&g_menu_owners, menu, owner);
}

uint32_t ui_menu_unload_detach(uintptr_t owner)
{
    return ui_menu_owners_detach(&g_menu_owners, owner);
}

void ui_menu_unload_sweep(void)
{
    ui_menu_owners_sweep(&g_menu_owners);
}

uint32_t ui_menu_unload_pending(void)
{
    return ui_menu_owners_pending(&g_menu_owners);
}
