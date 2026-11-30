/* The dk_ui handle of a module, and what happens to its state when it unloads (owner_unload.h). */
#include <dk/core/status.h>
#include <dk/gen/imports.h>
#include "dk_ui_core.h"
#include "defer_queue.h"
#include "dkrt.h"
#include "dialog_windows.h"
#include "menu_unload.h"
#include "module_views.h"
#include "name_view.h"
#include "owner_unload.h"
#include "poll.h"
#include "settings_list.h"
#include "tick_timers.h"

/* Called by the runtime (dkrt_unload_observer_add) with the owner id of a module or service file that is unloaded, after its fini and before its memory is freed: the
   record's views, menus (detached), SETTINGS rows and timers go. The owner key is the handle value (owner id + 1). */
static void ui_owner_gone(uint32_t owner)
{
    uintptr_t key = (uintptr_t)owner + 1;
    ui_settings_list_drop_owner(key);
    ui_dialog_windows_drop_owner(key);
    ui_module_views_drop_owner(key);
    if (ui_menu_unload_detach(key) != 0)
        ui_poll_start(); /* the retired menus are released from the poll */
    ui_tick_drop_owner(key);
    ui_defer_queue_drop_owner(key);
    ui_name_view_drop_owner(key);
}

/* Watch for unloads, once. */
static int observe_unloads(void)
{
    static int done;
    if (done)
        return 0;
    ui_menu_unload_init();
    if (dkrt_unload_observer_add((uintptr_t)ui_owner_gone) != 0)
        return -1;
    done = 1;
    return 0;
}

static int ui_token; /* the dk_ui handle: only a token, there is one UI service per image */

dk_ui *dk_ui_core_handle(void)
{
    return (dk_ui *)&ui_token;
}

int32_t dk_ui_open(dk_module_ctx *ctx, dk_ui **out)
{
    if (!ctx || !out)
        return DK_E_CONTRACT;
    int32_t owner = dkrt_ctx_owner((uintptr_t)ctx);
    if (owner < 0)
        return DK_E_CONTRACT;
    if (observe_unloads() != 0)
        return DK_E_NOMEM;
    *out =
        (dk_ui *)((uintptr_t)owner + 1); /* the handle names the owner; it is never dereferenced */
    return 0;
}
