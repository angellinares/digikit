/* The per-pass poll of core/ui (poll.h). */
#include <dk/gen/imports.h>
#include <dk/gen/log_kinds.h>
#include "dk_fw_input.h"
#include "dk_fw_menu.h"
#include "dkrt.h"
#include "module_views.h"
#include "poll.h"
#include "settings_list.h"
#include "tick_timers.h"

static void ui_poll(void);
static ui_defer g_defer;
static int g_polling;

/* On the runtime's per-pass list while a timer runs, a module view is open or the stock SETTINGS list waits for a rebuild. */
int ui_poll_start(void)
{
    if (g_polling)
        return 0;
    if (dkrt_poll_add((uintptr_t)ui_poll) != 0)
        return -1;
    g_polling = 1;
    return 0;
}

/* The key state for the actions that wait for a release: the firmware's key_down takes the code of the key event. */
static int key_is_down(void *unused, uint32_t code)
{
    (void)unused;
    return dk_fw_input_key_down(code) != 0;
}

static void ui_poll(void)
{
    uint32_t timers = ui_tick_run();
    ui_defer_poll(&g_defer, key_is_down, 0);
    ui_module_views_poll();
    ui_settings_list_pass();
    if (timers == 0 && ui_module_views_used() == 0 && ui_defer_pending(&g_defer) == 0 &&
        !ui_settings_list_dirty() && g_polling) {
        dkrt_poll_remove((uintptr_t)ui_poll);
        g_polling = 0;
    }
}

/* The queue of actions that wait for a key release starts the per-pass poll when it gets one. */
static int32_t defer_start(void *unused)
{
    (void)unused;
    return ui_poll_start();
}

static void defer_init(void)
{
    g_defer.start = defer_start;
}

ui_defer *ui_poll_defer(void)
{
    defer_init();
    return &g_defer;
}

void ui_poll_drop_owner(uintptr_t owner)
{
    ui_defer_drop_owner(&g_defer, owner);
}
