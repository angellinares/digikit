/* The per-pass poll of core/ui (poll.h). */
#include <dk/gen/imports.h>
#include <dk/gen/log_kinds.h>
#include "defer_queue.h"
#include "dkrt.h"
#include "menu_unload.h"
#include "module_views.h"
#include "poll.h"
#include "settings_list.h"
#include "tick_timers.h"

static void ui_poll(void);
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

static void ui_poll(void)
{
    uint32_t timers = ui_tick_run();
    ui_defer_queue_run();
    ui_module_views_poll();
    ui_settings_list_pass();
    ui_menu_unload_sweep();
    if (timers == 0 && ui_module_views_used() == 0 && ui_defer_queue_pending() == 0 &&
        !ui_settings_list_dirty() && ui_menu_unload_pending() == 0 && g_polling) {
        dkrt_poll_remove((uintptr_t)ui_poll);
        g_polling = 0;
    }
}
