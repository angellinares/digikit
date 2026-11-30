/* Host test of the unload dispatcher of core/ui: owner_unload.c itself, over fakes of the runtime (observer table, context owner) and of every owner of state that it tells
   (each fake records the call and the owner key). The test reads the order of the teardown and the keys, and what dk_ui_open hands out. The names that other tests of this
   library define are renamed. */
#pragma GCC diagnostic ignored "-Wpointer-to-int-cast"
#pragma GCC diagnostic ignored "-Wint-to-pointer-cast"
#pragma GCC diagnostic ignored "-Wunused-parameter"
#include <stdint.h>

#define dk_ui_open ou_dk_ui_open
#define dk_ui_core_handle ou_dk_ui_core_handle
#define dkrt_ctx_owner ou_ctx_owner
#define dkrt_unload_observer_add ou_observer_add
#define ui_poll_start ou_poll_start
#define ui_menu_unload_init ou_menu_unload_init
#define ui_menu_unload_detach ou_menu_unload_detach
#define ui_settings_list_drop_owner ou_settings_list_drop_owner
#define ui_dialog_windows_drop_owner ou_dialog_windows_drop_owner
#define ui_module_views_drop_owner ou_module_views_drop_owner
#define ui_tick_drop_owner ou_tick_drop_owner
#define ui_defer_queue_drop_owner ou_defer_queue_drop_owner
#define ui_name_view_drop_owner ou_name_view_drop_owner

#include "../../../src/owner_unload.c"

enum { ROWS = 1, DIALOG, VIEWS, MENUS, TICKS, DEFER, TEXT };

static int ctx_owner_result;
static int observers;
static uintptr_t observer_fn;
static int menu_inits;
static uint32_t detached; /* menus the fake detach reports */
static int poll_starts;
static int calls[16];
static uintptr_t keys[16];
static int n_calls;

static void note(int what, uintptr_t key)
{
    calls[n_calls] = what;
    keys[n_calls++] = key;
}

int32_t ou_ctx_owner(uintptr_t ctx)
{
    return ctx_owner_result;
}
int ou_observer_add(uintptr_t fn)
{
    observers++;
    observer_fn = fn;
    return 0;
}
void ou_menu_unload_init(void)
{
    menu_inits++;
}
uint32_t ou_menu_unload_detach(uintptr_t k)
{
    note(MENUS, k);
    return detached;
}
int ou_poll_start(void)
{
    poll_starts++;
    return 0;
}
void ou_set_detached(uint32_t n)
{
    detached = n;
}
int ou_poll_starts(void)
{
    return poll_starts;
}
void ou_settings_list_drop_owner(uintptr_t k)
{
    note(ROWS, k);
}
void ou_dialog_windows_drop_owner(uintptr_t k)
{
    note(DIALOG, k);
}
void ou_module_views_drop_owner(uintptr_t k)
{
    note(VIEWS, k);
}
void ou_tick_drop_owner(uintptr_t k)
{
    note(TICKS, k);
}
void ou_defer_queue_drop_owner(uintptr_t k)
{
    note(DEFER, k);
}
void ou_name_view_drop_owner(uintptr_t k)
{
    note(TEXT, k);
}

void ou_reset(void)
{
    ctx_owner_result = 0;
    n_calls = 0;
    detached = 0;
    poll_starts = 0;
}
/* dk_ui_open for the record whose owner id is `owner`; its handle, or 0 on refusal (`refused` is the status). */
uintptr_t ou_open(int owner, int32_t *status)
{
    dk_ui *ui = 0;
    ctx_owner_result = owner;
    *status = dk_ui_open((dk_module_ctx *)(uintptr_t)1, &ui);
    return (uintptr_t)ui;
}
int ou_observers(void)
{
    return observers;
}
int ou_menu_inits(void)
{
    return menu_inits;
}
void ou_gone(uint32_t owner)
{
    ((void (*)(uint32_t))observer_fn)(owner);
}
int ou_n_calls(void)
{
    return n_calls;
}
int ou_call(int i)
{
    return calls[i];
}
uintptr_t ou_key(int i)
{
    return keys[i];
}
