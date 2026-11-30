/* Host test of the menu owner table of core/ui (src/menu_owners.h, the same source core/ui links) over a fake of the menu objects (`ui_menu_ops`). A fake menu has a
   state like the real one: open or not, cut or not, and the submenu it links to. */
#include <stddef.h>
#include <stdint.h>
#include "../../../src/menu_owners.h"

#define MENUS 64
#define CALLS (4 * MENUS)

typedef struct fake_menu {
    int open;
    int cut;
    struct fake_menu *sub; /* the submenu row, 0: none */
    int cuts;
    int idle;     /* only core/ui's reference to the view is left */
    int released; /* how many times release ran */
} fake_menu;

static fake_menu menus[MENUS];
static ui_menu_owners table;
static int order[CALLS];
static int order_n;
static int retires;
static int leaks;
static int stucks;
static uintptr_t retire_owner;
static uintptr_t release_owner;
static int release_order_n;

/* the order of calls: 1 close, 2 cut, 3 unlink, 4 retired, 5 release */
static void note(int what)
{
    if (order_n < CALLS)
        order[order_n++] = what;
}

static void f_close(void *ctx, void *menu)
{
    (void)ctx;
    note(1);
    ((fake_menu *)menu)->open = 0;
}

static void f_cut(void *ctx, void *menu)
{
    fake_menu *m = menu;
    (void)ctx;
    note(2);
    m->cuts++;
    m->cut = 1;
}

static void f_unlink(void *ctx, void *menu, void *gone)
{
    fake_menu *m = menu;
    (void)ctx;
    note(3);
    if (m->sub == gone)
        m->sub = 0;
}

static void f_retire(void *ctx, uintptr_t owner, void *menu)
{
    (void)ctx;
    (void)menu;
    note(4);
    retires++;
    retire_owner = owner;
}

static int f_idle(void *ctx, void *menu)
{
    (void)ctx;
    return ((fake_menu *)menu)->idle;
}

static void f_release(void *ctx, uintptr_t owner, void *menu)
{
    (void)ctx;
    note(5);
    ((fake_menu *)menu)->released++;
    release_owner = owner;
    release_order_n++;
}

static void f_leaked(void *ctx, uintptr_t owner, void *menu)
{
    (void)ctx;
    (void)owner;
    (void)menu;
    leaks++;
}

static void f_stuck(void *ctx, uintptr_t owner, void *menu)
{
    (void)ctx;
    (void)owner;
    (void)menu;
    stucks++;
}

static const ui_menu_ops ops = {0,      f_close,   f_cut,    f_unlink, f_retire,
                                f_idle, f_release, f_leaked, f_stuck};
/* the table of a port that cannot release: menus are only told */
static const ui_menu_ops ops_no_release = {0,      f_close, f_cut,    f_unlink, f_retire,
                                           f_idle, 0,       f_leaked, 0};

void mo_reset(void)
{
    for (int i = 0; i < MENUS; i++)
        menus[i] = (fake_menu){0};
    order_n = 0;
    retires = 0;
    leaks = 0;
    stucks = 0;
    retire_owner = 0;
    release_owner = 0;
    release_order_n = 0;
    ui_menu_owners_init(&table, &ops);
}
void mo_reset_without_release(void)
{
    mo_reset();
    ui_menu_owners_init(&table, &ops_no_release);
}
void mo_set_idle(int menu, int idle)
{
    menus[menu].idle = idle;
}
uint32_t mo_sweep(void)
{
    return ui_menu_owners_sweep(&table);
}
uint32_t mo_pending(void)
{
    return ui_menu_owners_pending(&table);
}
int mo_released(int menu)
{
    return menus[menu].released;
}
uintptr_t mo_release_owner(void)
{
    return release_owner;
}
int mo_pending_slots(void)
{
    return UI_MENU_PENDING;
}
int mo_slots(void)
{
    return UI_MENU_SLOTS;
}
int mo_record(int menu, uintptr_t owner)
{
    return ui_menu_owners_record(&table, &menus[menu], owner);
}
int mo_record_null(uintptr_t owner)
{
    return ui_menu_owners_record(&table, 0, owner);
}
int mo_has_room(void)
{
    return ui_menu_owners_has_room(&table);
}
uint32_t mo_used(void)
{
    return ui_menu_owners_used(&table);
}
uint32_t mo_detach(uintptr_t owner)
{
    return ui_menu_owners_detach(&table, owner);
}
void mo_set_open(int menu)
{
    menus[menu].open = 1;
}
void mo_link(int from, int to)
{
    menus[from].sub = &menus[to];
}
int mo_open(int menu)
{
    return menus[menu].open;
}
int mo_cut(int menu)
{
    return menus[menu].cut;
}
int mo_cuts(int menu)
{
    return menus[menu].cuts;
}
int mo_linked(int menu)
{
    return menus[menu].sub != 0;
}
int mo_retires(void)
{
    return retires;
}
uintptr_t mo_retire_owner(void)
{
    return retire_owner;
}
int mo_order_n(void)
{
    return order_n;
}
int mo_order(int i)
{
    return order[i];
}

int mo_leaks(void)
{
    return leaks;
}
int mo_stucks(void)
{
    return stucks;
}
int mo_stuck_polls(void)
{
    return UI_MENU_STUCK_POLLS;
}
