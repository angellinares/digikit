/* Dialogs. ConfirmWindow and MultiChoiceWindow are make_shared blocks built by hand (0x10 control block, then the object), pushed on the Brain's view manager. The firmware frees them
   in its sweep. One dialog at a time: g_dialog (dialog_slot.h) holds the serial of the open one, who asked for it and its answer function; the answer callback frees the slot, and so does
   the detach callback of the window (a choice cancelled with NO has no answer). The window keeps no pointer into the asker's code: when the asker is unloaded the slot drops its answer function. */
#include <stddef.h>
#include <dk/core/status.h>
#include <dk/platform/ui.h>
#include <dk/platform/ui_text.h>
#include "dk_fw_mem.h"
#include "dk_fw_string.h"
#include "dk_fw_window.h"
#include "dialog_slot.h"
#include "dialog_windows.h"
#include "fw_block.h"
#include "fw_view.h"
#include "label.h"
#include "owner_unload.h"
#include "std_fn.h"

#define MAX_CHOICE 32

/* ---- dialogs ---------------------------------------------------------------------------------------------------------- */

static ui_dialog_slot g_dialog; /* the one open dialog */
static uint32_t g_serial;

/* the answer: the window closed itself first, then the slot frees itself and runs the asker's function if the asker is still loaded */
static void inv_answer(const uint32_t *any, int arg)
{
    (void)any;
    ui_dialog_answer(&g_dialog, arg);
}

static void inv_answer_bool(const uint32_t *any, int arg)
{
    inv_answer(any, (arg & 0xff) != 0);
}

/* the window left the view stack (detach, with the manager and the view as arguments): any way of closing ends the dialog */
static void inv_detach(const uint32_t *any)
{
    ui_dialog_detach(&g_dialog, any[0]);
}

static void on_detach(uint8_t *view, uint32_t serial)
{
    fn f = ui_make_fn(serial, 0, inv_detach);
    ((void (*)(uint8_t *, fn *))vtable(view)[VT_DETACH_ADD])(view, &f);
}

/* A dialog: its detach callback (any way of closing ends the dialog), then the push; 0 when shown. */
static int show(uint8_t *blk, uint32_t serial)
{
    on_detach(blk + 0x10, serial);
    return ui_push_shared(blk) ? 0 : -1;
}

int32_t dk_ui_confirm(dk_ui *ui, const char *title, const char *text, dk_ui_confirm_fn *done,
                      void *arg)
{
    if (ui_dialog_is_open(&g_dialog))
        return -1;
    uint8_t *blk = ui_new_block(0x7c, &fw_confirm_cb_vt);
    if (!blk)
        return -1;
    char t[81], x[81];
    cut(t, sizeof t, title);
    cut(x, sizeof x, text);
    uint8_t alloc = 0;
    uint32_t st, sx;
    dk_fw_string_std_string_ctor(&st, t, &alloc);
    dk_fw_string_std_string_ctor(&sx, x, &alloc);
    fn cb = ui_make_fn(0, 0, inv_answer_bool);
    uint32_t serial = ++g_serial;
    dk_fw_window_confirm_ctor(blk + 0x10, &st, &sx, (const std_function *)&cb, 0);
    dk_fw_string_std_string_dtor(&sx);
    dk_fw_string_std_string_dtor(&st);
    ui_dialog_begin(&g_dialog, serial, owner_of(ui), done, arg);
    if (show(blk, serial) != 0) {
        ui_dialog_detach(&g_dialog, serial);
        return -1;
    }
    return 0;
}

/* The text of a choice item, up to DK_UI_LIST_TEXT - 1 characters. An item "NAME\tREST" has its REST start at pixel `col` (the width of the longest NAME of the
   choice; with col -1 only the NAME is written, to measure it), so the rests of the items line up in the proportional list font (to the nearest 3 pixels: the popup draws a box for the PAD character). */
static void choice_item(char *buf, uint32_t size, const char *item, int col)
{
    uint32_t n = 0;
    while (item && item[n] && item[n] != '\t' && n + 1 < size) {
        buf[n] = item[n];
        n++;
    }
    buf[n] = 0;
    if (!item || item[n] != '\t' || col < 0)
        return;
    const char *r = item + n + 1;
    n = (uint32_t)dk_ui_pad_spaces(buf, (int)n, (int)size, col);
    for (; *r && n + 1 < size; r++)
        buf[n++] = *r;
    buf[n] = 0;
}

/* The stock constructor starts the selection (u32 at object +0x9c, `selected` of cf.window.struct.MultiChoiceWindow) at 0; the key handler, the
   paint and the callback read only that field, so a store after the constructor is the start. */
#define CHOICE_SELECTED offsetof(MultiChoiceWindow, selected)

int32_t dk_ui_choice_at(dk_ui *ui, const char *title, const char *const *items, int32_t n,
                        int32_t start, dk_ui_choice_fn *done, void *arg)
{
    if (ui_dialog_is_open(&g_dialog) || !items || n <= 0 || n > MAX_CHOICE)
        return -1;
    uint8_t *blk = ui_new_block(0xd8, &fw_choice_cb_vt);
    uint32_t *strs = (uint32_t *)ui_fw_new(4 * (uint32_t)n);
    if (!blk || !strs)
        return -1;
    uint8_t alloc = 0;
    char buf[DK_UI_LIST_TEXT];
    int col = 0;
    for (int i = 0; i < n; i++) {
        choice_item(buf, sizeof buf, items[i], -1);
        if (dk_ui_px_of(buf) > col)
            col = dk_ui_px_of(buf);
    }
    for (int i = 0; i < n; i++) {
        choice_item(buf, sizeof buf, items[i], col);
        dk_fw_string_std_string_ctor(&strs[i], buf, &alloc);
    }
    uint32_t vec[3] = {(uint32_t)strs, (uint32_t)(strs + n), (uint32_t)(strs + n)};
    uint32_t st;
    cut(buf, DK_UI_ROW, title);
    dk_fw_string_std_string_ctor(&st, buf, &alloc);
    fn cb = ui_make_fn(0, 0, inv_answer);
    uint32_t serial = ++g_serial;
    dk_fw_window_multichoice_ctor(blk + 0x10, vec, &st, (const std_function *)&cb, 1);
    *(uint32_t *)(blk + 0x10 + CHOICE_SELECTED) = (start >= 0 && start < n) ? (uint32_t)start : 0;
    dk_fw_string_std_string_dtor(&st);
    for (int i = 0; i < n; i++)
        dk_fw_string_std_string_dtor(&strs[i]);
    dk_fw_mem_free((uint8_t *)strs);
    ui_dialog_begin(&g_dialog, serial, owner_of(ui), done, arg);
    if (show(blk, serial) != 0) {
        ui_dialog_detach(&g_dialog, serial);
        return -1;
    }
    return 0;
}

int32_t dk_ui_choice(dk_ui *ui, const char *title, const char *const *items, int32_t n,
                     dk_ui_choice_fn *done, void *arg)
{
    return dk_ui_choice_at(ui, title, items, n, 0, done, arg);
}

int32_t dk_ui_toast(dk_ui *ui, const char *text)
{
    (void)ui;
    char buf[DK_UI_TOAST + 1];
    cut(buf, sizeof buf, text);
    dk_fw_window_toast(dk_fw_window_ui_states(), "%s", buf);
    return 0;
}

void ui_dialog_windows_drop_owner(uintptr_t owner)
{
    ui_dialog_drop_owner(&g_dialog, owner);
}
