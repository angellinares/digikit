/* The SETTINGS rows of modules: the registry (settings_rows.h) filled by dk_ui_settings_row and the glue to the firmware's SETTINGS menu. */
#include <dk/core/status.h>
#include <dk/gen/imports.h>
#include <dk/gen/log_kinds.h>
#include <dk/platform/ui.h>
#include "dk_ui_core.h"
#include "dk_fw_menu.h"
#include "dkrt.h"
#include "owner_unload.h"
#include "poll.h"
#include "settings_list.h"
#include "settings_rows.h"

#define UI_MENU_ROWS_NO_REBUILD                                                                    \
    1 /* DK_LOG_MENU action: the port has no SETTINGS list rebuild, so a row added later waits for the next stock build */

static ui_settings_rows g_rows;

/* -- SETTINGS rows -- */

static void run_settings_row(void *key, int32_t unused)
{
    (void)unused;
    ui_rows_run(&g_rows, (const ui_row_key *)key);
}

/* Called from dk_hook (shim.s) after the app's rows. */
void ui_settings_rows_tail(uint8_t *settings_menu)
{
    /* the one list of the session: ui_poll builds it again when the rows change */
    for (uint32_t i = 0; i < g_rows.n; i++)
        dk_ui_stock_row(settings_menu, g_rows.row[i].text, run_settings_row,
                        (void *)g_rows.row[i].key);
    ui_rows_built(&g_rows, settings_menu);
}

/* Called from dk_dtor_hook (shim.s) at the entry of the SETTINGS menu destructor: the kept menu pointer must not outlive the object. */
void ui_settings_menu_gone(uint8_t *settings_menu)
{
    ui_rows_gone(&g_rows, settings_menu);
}

int32_t dk_ui_settings_row(dk_ui *ui, const char *text, dk_ui_settings_open_fn *open, void *arg)
{
    char name[DK_UI_MODULE_NAME];
    ui_owner_name(owner_of(ui), dkrt_record_name, name);
    int32_t r =
        ui_rows_add(&g_rows, owner_of(ui), name, dkrt_phase() == DKRT_PHASE_INIT, text, open, arg);
    if (r == 0 && ui_rows_dirty(&g_rows))
        ui_poll_start(); /* a row added after the stock list was built: the next pass builds it again */
    return r;
}

void ui_settings_list_pass(void)
{
    /* both anchors are optional (a port without them: no rebuild; volatile, so that the compiler keeps the test) */
    ui_rows_rebuild_fn *volatile rebuild = dk_fw_menu_settings_list_rebuild;
    const volatile uint32_t vtable = (uint32_t)(uintptr_t)&dk_fw_menu_settings_vtable;
    if (ui_rows_pass(&g_rows, rebuild, vtable) < 0) {
        /* once: this firmware port has no list rebuild, so a row added after the first build shows after the next stock build only */
        uint32_t args[5] = {UI_MENU_ROWS_NO_REBUILD, 0, 0, 0, 0};
        dk_log_event(DK_LOG_MENU, 0, args);
    }
}

int ui_settings_list_dirty(void)
{
    return ui_rows_dirty(&g_rows);
}

void ui_settings_list_drop_owner(uintptr_t owner)
{
    ui_rows_remove_owner(&g_rows, owner);
    if (ui_rows_dirty(&g_rows))
        ui_poll_start(); /* the stock list still shows the owner's row: the next pass builds it again */
}
