/* The own View vtables of a list and of a text page, the keys of a list and the check marks (menu.h). A list and a text page get a copy of the firmware's View vtable (core/ui's own
   RAM, one per kind, written once) with slot 4 (paint) and, for a list, slot 2 (key) replaced; the replacement calls the stock thunk for everything it does not handle. */
#include <stddef.h>
#include <dk/platform/ui.h>
#include "dk_fw_draw.h"
#include "dk_fw_menu.h"
#include "dk_fw_text.h"
#include "fw_view.h"
#include "menu.h"

/* The key ids of the firmware's key events (the id at +0xc of the event): the device's `[input.keys]` (YES, LEVEL_PUSH as the second YES, NO, RIGHT) and `[input.key_flags]`, in the per-device object src/keys/<dev>.s. */
extern const uint32_t dk_ui_view_keys[6];
#define KEY_YES (dk_ui_view_keys[0])
/* KEY_YES2 is the id of LEVEL_PUSH, a second key that the stock handler treats like YES. */
#define KEY_YES2 (dk_ui_view_keys[1])
#define KEY_NO (dk_ui_view_keys[2])
#define KEY_RIGHT (dk_ui_view_keys[3])
/* The flags word of a key event (+0x10): the bit set on a press (the move keys act on it) and the bit set on a release (YES and NO act on it), as the firmware's own
   handler reads them. Device data: `[input.key_flags]`. */
#define KEYFL_PRESS (1u << dk_ui_view_keys[4])
#define KEYFL_RELEASE (1u << dk_ui_view_keys[5])

/* ---- own View vtables ------------------------------------------------------------------------------------------------- */

static uint32_t g_text_vt[VT_WORDS];
static uint32_t g_list_vt[VT_WORDS];
/* the stock handlers: words of the firmware vtable (32 bits on the device); uintptr_t so that the host test can point them at a fake */
static uintptr_t g_text_stock_paint;
static uintptr_t g_list_stock_paint;
static uintptr_t g_list_stock_key;

/* The stock View vtable slots 2 and 4 of these views are thunks that start with `moveq #-0x38,d0` (0x70c8). */
static int is_thunk(uint32_t addr)
{
    return *(const uint16_t *)addr == 0x70c8;
}

/* A text page paints without the highlighted row: the cursor is set out of range around the stock paint. */
static void text_paint(uint8_t *view, uint8_t *canvas)
{
    uint32_t *cursor = (uint32_t *)(view - VIEW_AT + offsetof(VerticalMenuView, cursor));
    uint32_t saved = *cursor;
    *cursor = 0x7fffffff;
    ((void (*)(uint8_t *, uint8_t *))g_text_stock_paint)(view, canvas);
    *cursor = saved;
}

/* A list with no rows. The firmware's list code is not made for an empty Menu (its paint, LED and key code read the item at the
   selection), so an empty list keeps one hidden item (see refill) and its paint is ours: the title bar and the descriptor's empty
   text, centred. The bar is drawn as the stock paint draws it: clear the bar, the title (flags 2 at x 0x40, y 0x41 minus the field at
   +0x84, which is 7), the two side lines, then an invert fill of the inside (y counts from the bottom). */
static void list_paint(uint8_t *view, uint8_t *canvas)
{
    uint8_t *obj = view - VIEW_AT;
    dk_ui_menu *m = *(dk_ui_menu **)(obj + POP_EXT_AT);
    if (!m || !m->d || m->n != 0) {
        ((void (*)(uint8_t *, uint8_t *))g_list_stock_paint)(view, canvas);
        return;
    }
    const CompactVerticalMenuView *c = (const CompactVerticalMenuView *)obj;
    int d = (int)read_u32(obj + 0x84);
    int x0 = c->x, x1 = c->x + (int)c->width - 1;
    const char *title = (const char *)c->title;
    dk_fw_draw_fill_rect(canvas, 0, 0x3f, 0x7f, 0x40 - d, 0);
    if (title)
        dk_fw_text_draw_fmt(canvas, obj + CMP_FONT_AT, 0x40, 0x41 - d, 2, "%s", title);
    dk_fw_draw_fill_rect(canvas, x0, 0x3e, x0, 0x41 - d, -1);
    dk_fw_draw_fill_rect(canvas, x1, 0x3e, x1, 0x41 - d, -1);
    dk_fw_draw_fill_rect(canvas, x0 + 1, 0x3f, x1 - 1, 0x40 - d, -1);
    if (m->d->empty)
        dk_fw_text_draw_fmt(canvas, obj + CMP_FONT_AT, 0x40, 0x1c, 2, "%s", m->d->empty);
}

static void toggle_check(dk_ui_menu *m, int row_);

static void open_panel(dk_ui_menu *m)
{
    dk_ui_menu *pm = m->panel;
    uint8_t *obj = m->obj;
    int row_ = (int)((MenuWithPopoutSideBarsView *)obj)->main.selected;
    if (!pm || !m->d->panel || row_ < 0 || row_ >= m->n)
        return;
    dk_fw_menu_clear_items(pm->obj);
    pm->n = 0;
    pm->filling = 1;
    m->d->panel(pm, row_, m->d->arg);
    pm->filling = 0;
    if (pm->n > 0)
        dk_fw_menu_popout_set_active(obj, pm->obj);
}

/* Keys of a list. Everything not handled here goes to the stock handler (focus moves, cursor, NO closes). */
static uint32_t list_key(uint8_t *view, uint8_t *ev)
{
    uint8_t *obj = view - VIEW_AT;
    dk_ui_menu *m = *(dk_ui_menu **)(obj + POP_EXT_AT);
    MenuWithPopoutSideBarsView *p = (MenuWithPopoutSideBarsView *)obj;
    uint32_t id = read_u32(ev + 0xc), fl = read_u32(ev + 0x10);
    if (m && m->d && p->active == (uint32_t)obj) {
        if (id == KEY_NO && (fl & KEYFL_RELEASE) && m->d->back && m->d->back(m->d->arg) == 1)
            return 1;
        /* only the hidden item: YES and RIGHT have nothing to act on or open; every other key (NO, the cursor keys, an unknown one) is the stock handler's */
        if (m->n == 0 && (id == KEY_YES || id == KEY_YES2 || id == KEY_RIGHT))
            return 1;
        if (m->n == 0)
            return ((uint32_t (*)(uint8_t *, uint8_t *))g_list_stock_key)(view, ev);
        if (id == KEY_RIGHT && (fl & KEYFL_PRESS) && m->d->panel && p->has_right) {
            open_panel(m);
            return 1;
        }
        if ((id == KEY_YES || id == KEY_YES2) && (fl & KEYFL_RELEASE) && m->d->check) {
            int row_ = (int)p->main.selected;
            if (row_ >= 0 && row_ < m->n)
                toggle_check(m, row_);
            return 1;
        }
    }
    return ((uint32_t (*)(uint8_t *, uint8_t *))g_list_stock_key)(view, ev);
}

/* Copies the View vtable of `obj` into `copy` and replaces slot 4 (and slot 2 when key is not 0). 0 when a slot is not the thunk. */
static int own_vtable(uint8_t *obj, uint32_t *copy, uintptr_t *stock_paint, uintptr_t *stock_key,
                      void *paint, void *key)
{
    uint32_t *old = *(uint32_t **)(obj + VIEW_AT);
    if (old == &copy[2])
        return 1;
    if (!*stock_paint) {
        if (!is_thunk(old[VT_PAINT]) || (key && !is_thunk(old[VT_KEY])))
            return 0;
        for (int i = 0; i < VT_WORDS; i++)
            copy[i] = old[i - 2];
        *stock_paint = copy[2 + VT_PAINT];
        copy[2 + VT_PAINT] = (uint32_t)paint;
        if (key) {
            *stock_key = copy[2 + VT_KEY];
            copy[2 + VT_KEY] = (uint32_t)key;
        }
    }
    *(uint32_t **)(obj + VIEW_AT) = &copy[2];
    return 1;
}

int ui_list_vtable_own(uint8_t *obj)
{
    return own_vtable(obj, g_list_vt, &g_list_stock_paint, &g_list_stock_key, (void *)list_paint,
                      (void *)list_key);
}

int ui_text_vtable_own(uint8_t *obj)
{
    return own_vtable(obj, g_text_vt, &g_text_stock_paint, 0, (void *)text_paint, 0);
}

/* ---- check marks ------------------------------------------------------------------------------------------------------ */

static int ui_checked(const dk_ui_menu *list, int row_)
{
    if (!list || list->kind != K_LIST || row_ < 0)
        return 0;
    return dk_fw_menu_is_checked(list->obj, row_) & 1;
}

static void ui_check(dk_ui_menu *list, int row_, int on)
{
    if (!list || list->kind != K_LIST || row_ < 0)
        return;
    int cur = ui_checked(list, row_);
    if (on && !cur)
        dk_fw_menu_check(list->obj, row_);
    else if (!on && cur)
        dk_fw_menu_uncheck(list->obj, row_);
    ui_menu_invalidate(list);
}

static void toggle_check(dk_ui_menu *m, int row_)
{
    int on = !ui_checked(m, row_);
    ui_check(m, row_, on);
    if (m->d->check)
        m->d->check(m->d->arg, row_, on);
}

void dk_ui_menu_check(dk_ui_menu *list, int32_t row, int32_t on)
{
    ui_check(list, (int)row, (int)on);
}

int32_t dk_ui_menu_checked(const dk_ui_menu *list, int32_t row)
{
    return ui_checked(list, (int)row);
}
