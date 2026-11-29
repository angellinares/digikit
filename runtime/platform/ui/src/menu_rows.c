/* The rows of a menu and their firmware items (menu.h). A row is one of an action, a submenu, a text, a toggle and a value; its item is a stock MenuItem whose std::functions keep
   two words (the menu and the row number) in the function's own storage: no heap per row. The row data lives in an array of the menu that a refill rewrites. */
#include <stddef.h>
#include <dk/gen/imports.h>
#include <dk/platform/ui.h>
#include "dk_ui_core.h"
#include "dk_fw_mem.h"
#include "dk_fw_menu.h"
#include "dk_fw_text.h"
#include "fw_block.h"
#include "fw_operands.h"
#include "label.h"
#include "menu.h"
#include "std_fn.h"

#define LIST_ROWS 8
#define LIST_COLS 20 /* characters of a list row that the label of a toggle or value row fills */

/* ---- rows ------------------------------------------------------------------------------------------------------------- */

static void run_row(dk_ui_menu *m, int i);
static void draw_row(dk_ui_menu *m, int i, uint8_t *canvas, int x, int y);
static void adjust_row(dk_ui_menu *m, int i, int delta);

static void inv_act(const uint32_t *any)
{
    run_row((dk_ui_menu *)any[0], (int)any[1]);
}

static void inv_draw(const uint32_t *any, uint8_t *item, uint8_t *canvas, int x, int y)
{
    (void)item;
    draw_row((dk_ui_menu *)any[0], (int)any[1], canvas, x, y);
}

static void inv_adjust(const uint32_t *any, uint8_t *item, int delta)
{
    (void)item;
    adjust_row((dk_ui_menu *)any[0], (int)any[1], delta);
}

/* Field by field: a struct assignment would call memcpy, which this module does not link. */
static void rowcpy(row *d, const row *s)
{
    d->kind = s->kind;
    d->fn = s->fn;
    d->ctx = s->ctx;
    d->arg = s->arg;
    d->value = s->value;
    d->min = s->min;
    d->max = s->max;
    d->sub = s->sub;
}

static row *add_row(dk_ui_menu *m)
{
    if (m->n == m->cap) {
        int cap = m->cap ? m->cap * 2 : LIST_ROWS;
        row *r = (row *)ui_fw_new((uint32_t)cap * sizeof(row));
        if (!r)
            return 0;
        for (int i = 0; i < m->n; i++)
            rowcpy(&r[i], &m->rows[i]);
        if (m->rows)
            dk_fw_mem_free((uint8_t *)m->rows);
        m->rows = r;
        m->cap = cap;
    }
    row *r = &m->rows[m->n];
    r->kind = 0;
    r->fn = 0;
    r->ctx = 0;
    r->arg = 0;
    r->value = 0;
    r->min = r->max = 0;
    r->sub = 0;
    return r;
}

/* One MenuItem with a text label and an action. `adj` is an empty or an encoder function, `draw` 0 (no value drawn) or the function
   that draws the value. `keep_icon`: keep the stock icon the builder gives every item (a row among the stock SETTINGS rows). */
static uint8_t *make_item(const char *text, const fn *act, const fn *adj, const fn *draw,
                          int keep_icon, uint32_t label_size)
{
    char label[DK_UI_LIST_TEXT];
    cut(label, label_size, text);
    uint8_t *item = ui_fw_new(sizeof(MenuItem));
    if (!item)
        return 0;
    dk_fw_menu_item_builder(item, label, (const std_function *)act, stock_icon(),
                            (const std_function *)adj);
    if (keep_icon)
        return item;
    /* the builder gave the item the stock icon's draw function; drop it (its manager frees the copied bitmap) */
    fn *d = (fn *)(item + offsetof(MenuItem, draw));
    if (d->mgr)
        ((mgr_fn)d->mgr)(&d->w0, &d->w0, 3);
    if (draw) {
        d->w0 = draw->w0;
        d->w1 = draw->w1;
        d->mgr = draw->mgr;
        d->inv = draw->inv;
    } else {
        d->w0 = d->w1 = d->mgr = d->inv = 0;
    }
    return item;
}

/* A list calls the draw function of an item with an origin that is not the row's (a value drawn there lands on the title bar). A toggle or
   value row of a list shows its value in its label instead: the text, then ON, OFF or the number (three digits) at the right end of
   LIST_COLS columns. A change fills the list again (value_changed), which writes the label again. */
static void value_label(char *out, const char *text, const row *r)
{
    char val[4];
    int v = r->value ? *r->value : 0, vn = 3, n = 0;
    if (r->kind == R_TOGGLE) {
        val[0] = 'O';
        val[1] = v ? 'N' : 'F';
        val[2] = 'F';
        vn = v ? 2 : 3;
    } else {
        val[0] = v < 0 ? '-' : (char)('0' + (v / 100) % 10);
        if (v < 0)
            v = -v;
        val[1] = (char)('0' + (v / 10) % 10);
        val[2] = (char)('0' + v % 10);
    }
    while (text[n] && n < LIST_COLS - vn - 1) {
        out[n] = text[n];
        n++;
    }
    while (n < LIST_COLS - vn)
        out[n++] = ' ';
    for (int k = 0; k < vn; k++)
        out[n++] = val[k];
    out[n] = 0;
}

/* A toggle or value changed: a list writes its labels again (the selection stays), a menu draws the value. */
static void value_changed(dk_ui_menu *m)
{
    if (m->kind == K_LIST)
        ui_menu_refill(m, 0);
    else
        ui_menu_invalidate(m);
}

void ui_menu_add_item(dk_ui_menu *m, const char *text, int i, int with_value)
{
    char label[DK_UI_ROW];
    int in_list = m->kind == K_LIST && with_value &&
                  (m->rows[i].kind == R_TOGGLE || m->rows[i].kind == R_VALUE);
    if (in_list) {
        value_label(label, text, &m->rows[i]);
        text = label;
    }
    fn act = ui_make_fn((uint32_t)m, (uint32_t)i, inv_act);
    fn adj = ui_make_fn(0, 0, 0);
    adj.mgr = 0;
    if (with_value && m->rows[i].kind == R_VALUE)
        adj = ui_make_fn((uint32_t)m, (uint32_t)i, inv_adjust);
    fn draw = ui_make_fn((uint32_t)m, (uint32_t)i, inv_draw);
    int list_text = m->kind == K_LIST && i < m->n && m->rows[i].kind == R_TEXT;
    uint8_t *item = make_item(text, &act, &adj, with_value && !in_list ? &draw : 0, 0,
                              list_text ? DK_UI_LIST_TEXT : DK_UI_ROW);
    if (item)
        dk_fw_menu_add_item(m->obj, item);
}

/* For other core modules: a row among the rows of a stock menu (SETTINGS), with its icon. fn(ctx, 0) runs on YES. */
static void inv_stock(const uint32_t *any)
{
    ((dk_ui_action_fn *)any[0])((void *)any[1], 0);
}

void dk_ui_stock_row(uint8_t *stock_menu, const char *text, dk_ui_action_fn *fn_, void *ctx)
{
    fn act = ui_make_fn((uint32_t)fn_, (uint32_t)ctx, inv_stock);
    fn adj = ui_make_fn(0, 0, 0);
    adj.mgr = 0;
    uint8_t *item = make_item(text, &act, &adj, 0, 1, DK_UI_ROW);
    if (item)
        dk_fw_menu_add_item(stock_menu, item);
}

static void add(dk_ui_menu *m, const char *text, uint8_t kind, dk_ui_action_fn *fn_, void *ctx,
                int arg, int with_value)
{
    if (!m)
        return;
    row *r = add_row(m);
    if (!r)
        return;
    r->kind = kind;
    r->fn = fn_;
    r->ctx = ctx;
    r->arg = arg;
    m->n++;
    ui_menu_add_item(m, text, m->n - 1, with_value);
    ui_menu_invalidate(m);
}

static void list_focus_main(dk_ui_menu *m)
{
    if (m->kind == K_PANEL && m->owner)
        dk_fw_menu_popout_set_active(m->owner->obj, m->owner->obj);
}

static void run_row(dk_ui_menu *m, int i)
{
    if (!m || i < 0 || i >= m->n)
        return;
    row r;
    rowcpy(&r, &m->rows[i]); /* a callback may refill the menu */
    list_focus_main(m);
    switch (r.kind) {
    case R_ACTION:
        if (r.fn)
            r.fn(r.ctx, r.arg);
        break;
    case R_SUBMENU:
        ui_menu_open(r.sub);
        break;
    case R_TOGGLE:
        if (r.value) {
            int v = *r.value == 0;
            *r.value = v;
            value_changed(m);
            if (r.fn)
                r.fn(r.ctx, v);
        }
        break;
    default:
        break;
    }
}

static void adjust_row(dk_ui_menu *m, int i, int delta)
{
    if (!m || i < 0 || i >= m->n || m->rows[i].kind != R_VALUE || !m->rows[i].value)
        return;
    row r;
    rowcpy(&r, &m->rows[i]);
    int v = *r.value + delta;
    if (v > r.max)
        v = r.max;
    if (v < r.min)
        v = r.min;
    if (v == *r.value)
        return;
    *r.value = v;
    value_changed(m);
    if (r.fn)
        r.fn(r.ctx, v);
}

static void draw_row(dk_ui_menu *m, int i, uint8_t *canvas, int x, int y)
{
    if (!m || i < 0 || i >= m->n || !m->font)
        return;
    const row *r = &m->rows[i];
    int v = r->value ? *r->value : 0;
    if (r->kind == R_TOGGLE)
        dk_fw_text_draw_box(canvas, m->font, x + 0x4e, y + 2, 2, 0, 0, "%s", v ? "ON" : "OFF");
    else if (r->kind == R_VALUE)
        dk_fw_text_draw_box(canvas, m->font, x + 0x4e, y + 2, 2, 0, 0, "%03d", v);
}

static void ui_action(dk_ui_menu *m, const char *text, dk_ui_action_fn *fn_, void *ctx, int arg)
{
    add(m, text, R_ACTION, fn_, ctx, arg, 0);
}

static void ui_submenu(dk_ui_menu *m, const char *text, dk_ui_menu *sub)
{
    if (!sub)
        return;
    if (m) {
        row *r = add_row(m);
        if (!r)
            return;
        r->kind = R_SUBMENU;
        r->sub = sub;
        m->n++;
        ui_menu_add_item(m, text, m->n - 1, 0);
        ui_menu_invalidate(m);
    }
}

static void ui_text(dk_ui_menu *m, const char *text)
{
    add(m, text, R_TEXT, 0, 0, 0, 0);
}

static void ui_toggle(dk_ui_menu *m, const char *text, int *value, dk_ui_action_fn *changed,
                      void *ctx)
{
    if (!m)
        return;
    row *r = add_row(m);
    if (!r)
        return;
    r->kind = R_TOGGLE;
    r->value = value;
    r->fn = changed;
    r->ctx = ctx;
    m->n++;
    ui_menu_add_item(m, text, m->n - 1, 1);
    ui_menu_invalidate(m);
}

static void ui_value(dk_ui_menu *m, const char *text, int *value, int min, int max,
                     dk_ui_action_fn *changed, void *ctx)
{
    if (!m)
        return;
    row *r = add_row(m);
    if (!r)
        return;
    r->kind = R_VALUE;
    r->value = value;
    r->min = min;
    r->max = max;
    r->fn = changed;
    r->ctx = ctx;
    m->n++;
    ui_menu_add_item(m, text, m->n - 1, 1);
    ui_menu_invalidate(m);
}

void dk_ui_menu_add_text(dk_ui_menu *m, const char *text)
{
    ui_text(m, text);
}

void dk_ui_menu_add_action(dk_ui_menu *m, const char *text, dk_ui_action_fn *run, void *arg,
                           int32_t value)
{
    ui_action(m, text, (dk_ui_action_fn *)run, arg, (int)value);
}

void dk_ui_menu_add_submenu(dk_ui_menu *m, const char *text, dk_ui_menu *sub)
{
    ui_submenu(m, text, sub);
}

void dk_ui_menu_add_toggle(dk_ui_menu *m, const char *text, int32_t *value,
                           dk_ui_action_fn *changed, void *arg)
{
    ui_toggle(m, text, (int *)value, (dk_ui_action_fn *)changed, arg);
}

void dk_ui_menu_add_value(dk_ui_menu *m, const char *text, int32_t *value, int32_t min, int32_t max,
                          dk_ui_action_fn *changed, void *arg)
{
    ui_value(m, text, (int *)value, (int)min, (int)max, (dk_ui_action_fn *)changed, arg);
}
