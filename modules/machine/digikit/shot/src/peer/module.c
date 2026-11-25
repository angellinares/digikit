#include <dk/core/module.h>
#include <dk/sample/picker.h>
#include "module_ids.h"

static int picker_ready;

static int32_t init(dk_module_ctx *ctx)
{
    dk_sample_pool *pool;
    dk_files *files;
    dk_ui *ui;
    dk_settings *settings = 0;
    if (!dk_module_ctx_add_machine(ctx, DK_MACHINE_ID_SHOT, "SHOT", "SHT"))
        return DK_E_CONTRACT;
    int32_t rc = dk_sample_pool_open(ctx, &pool);
    if (rc != DK_OK)
        return rc;
    if (dk_settings_open(ctx, &settings) != DK_OK)
        settings = 0;
    picker_ready = dk_files_open(ctx, &files) == DK_OK && dk_ui_open(ctx, &ui) == DK_OK &&
                   dk_sample_picker_init_slots(pool, files, ui, settings, 1) == DK_OK;
    return DK_OK;
}

static void choose(void *arg, int32_t value)
{
    (void)arg;
    (void)value;
    dk_sample_picker_open_pool(0, 0, 0);
}

static void menu(dk_module_ctx *ctx, dk_ui_menu *m)
{
    (void)ctx;
    if (picker_ready)
        dk_ui_menu_add_action(m, "CHOOSE SAMPLE", choose, 0, 0);
}

static void fini(dk_module_ctx *ctx)
{
    (void)ctx;
    if (picker_ready)
        dk_sample_picker_fini();
    picker_ready = 0;
}

const dk_module_def dk_module = {.init = init, .menu = menu, .fini = fini};
