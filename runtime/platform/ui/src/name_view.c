/* Text input: the stock NameView (8-argument constructor, no number) with `done` as the std::function<void(std::string, int)> the firmware calls on YES. One input at a time. */
#include <stddef.h>
#include <dk/core/status.h>
#include <dk/platform/ui.h>
#include "dk_fw_string.h"
#include "dk_fw_window.h"
#include "fw_block.h"
#include "fw_operands.h"
#include "fw_view.h"
#include "label.h"
#include "name_view.h"
#include "owner_unload.h"
#include "defer_queue.h"
#include "poll.h"
#include "screen_event.h"
#include "std_fn.h"
#include "text_input.h"

static ui_text_input g_text;

/* -- text input -- */

/* How many characters the NameView edit box takes without a number prefix: the largest maxlen that a stock call site passes (16, in 21 call sites of the
   NameView wrapper); no fw rule holds it, it is evidence from those sites. The API cap (15) is below it. */
#define NAME_SCREEN_MAX 16u

/* The firmware's `done`, a std::function<void(std::string, int)>: invoker(storage, std::string *, number) on YES, before the screen closes. The text is
   the COW string's characters, trailing blanks already removed. */
static void inv_name_done(const uint32_t *any, const uint32_t *str, int number)
{
    (void)any;
    (void)number;
    ui_text_done(&g_text, (const char *)*str);
}

/* Any way of closing ends the input (NO has no done). */
static void inv_name_detached(const uint32_t *any)
{
    ui_text_gone(&g_text, any[0]);
}

/* NameView(this, prompt, initial, number 0, maxlen, show_number 0, number_fmt "", done) in a make_shared block, pushed as the dialogs are. 0 when shown. */
static int32_t fwt_push(void *fw, const dk_ui_text_input_desc *d, const char *initial,
                        uint32_t serial)
{
    (void)fw;
    if (!fw_screens())
        return DK_E_CONTRACT;
    uint8_t *blk = ui_new_block(sizeof(NameView), &fw_name_cb_vt);
    if (!blk)
        return DK_E_NOMEM;
    uint8_t *obj = blk + 0x10;
    uint8_t alloc = 0;
    uint32_t prompt, start, fmt;
    char title[DK_UI_ROW + 1];
    cut(title, sizeof title, d->title);
    dk_fw_string_std_string_ctor(&prompt, title, &alloc);
    dk_fw_string_std_string_ctor(&start, initial, &alloc);
    dk_fw_string_std_string_ctor(&fmt, "", &alloc);
    fn done = ui_make_fn(0, 0, inv_name_done);
    dk_fw_window_name_ctor(obj, &prompt, &start, 0, (int32_t)d->max_len, 0, &fmt,
                           (const std_function *)&done);
    dk_fw_string_std_string_dtor(&fmt);
    dk_fw_string_std_string_dtor(&start);
    dk_fw_string_std_string_dtor(&prompt);
    fn gone = ui_make_fn(serial, 0, inv_name_detached);
    ((void (*)(uint8_t *, fn *))vtable(obj)[VT_DETACH_ADD])(obj, &gone);
    return ui_push_shared(blk) ? 0 : DK_E_NOMEM;
}

static void fwt_emit(void *fw, uint32_t kind, uint32_t flags, uintptr_t owner, uint32_t a)
{
    (void)fw;
    emit_event(kind, flags, owner, a, 0);
}

static const ui_text_fw g_text_fw = {0, fwt_push, fwt_emit};

int32_t dk_ui_text_input(dk_ui *ui, const dk_ui_text_input_desc *d)
{
    if (!g_text.fw) {
        g_text.fw = &g_text_fw;
        g_text.defer = ui_defer_queue_get();
    }
    return ui_text_open(&g_text, owner_of(ui), d, NAME_SCREEN_MAX);
}

void ui_name_view_drop_owner(uintptr_t owner)
{
    ui_text_drop_owner(&g_text, owner);
}
