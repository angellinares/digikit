/* The menus of core/ui: a plain menu and a text page are a stock VerticalMenuView, a DK_UI_LIST a stock MenuWithPopoutSideBarsView (a list with a title bar, check marks and a
   right side panel). Each is built once, in the firmware heap, through a shared_ptr<View> this module owns (dk_make_sp), so the firmware frees the view only with the last copy; when the owning content
   module unloads the menu is detached and retired (menu_unload.c): its view and allocations are given back when the view stack has let go. The view stack only holds copies. */
#include <stddef.h>
#include <dk/core/status.h>
#include <dk/platform/ui.h>
#include "dk_ui_core.h"
#include "dk_fw_menu.h"
#include "dk_fw_string.h"
#include "dk_fw_view.h"
#include "fw_block.h"
#include "fw_operands.h"
#include "fw_view.h"
#include "menu.h"
#include "menu_unload.h"
#include "owner_unload.h"

void ui_menu_invalidate(dk_ui_menu *m)
{
    dk_fw_view_invalidate(m->obj + VIEW_AT);
}

/* A zeroed heap block the size of a VerticalMenuView's tail: the parent dk_make_sp clears a shared_ptr in (at +0x90). */
static uint8_t *g_parent;

static int rows_of(const uint8_t *obj)
{
    return (int)((read_u32(obj + offsetof(CompactVerticalMenuView, items_end)) -
                  read_u32(obj + offsetof(CompactVerticalMenuView, items_begin))) >>
                 3);
}

static int build_menu(dk_ui_menu *m, const dk_ui_menu_desc *d)
{
    uint32_t title;
    uint8_t alloc = 0;
    uint8_t *obj;
    dk_fw_string_std_string_ctor(&title, d->title ? d->title : "", &alloc);
    if (m->kind == K_LIST) {
        obj = ui_fw_new(POP_EXT_AT + 8);
        if (!obj)
            goto fail;
        dk_fw_menu_popout_ctor(obj, d->name, 0x40, 0, 1, 1);
        dk_fw_menu_set_title(obj, &title);
        m->font = obj + CMP_FONT_AT;
        *(dk_ui_menu **)(obj + POP_EXT_AT) = m;
        m->obj = obj;
        if (!ui_list_vtable_own(obj))
            goto fail;
        dk_ui_menu *pm = (dk_ui_menu *)ui_fw_new(sizeof(dk_ui_menu));
        if (!pm)
            goto fail;
        pm->kind = K_PANEL;
        pm->obj = obj + POP_PANEL_AT;
        pm->font = obj + CMP_FONT_AT;
        pm->owner = m;
        m->panel = pm;
    } else {
        obj = ui_fw_new(sizeof(VerticalMenuView));
        if (!obj)
            goto fail;
        dk_fw_menu_vertical_menu_view_ctor(obj, d->name, 8, &title, 0);
        m->obj = obj;
        m->font = vmv_font();
        if (m->kind == K_TEXT && !ui_text_vtable_own(obj))
            goto fail;
    }
    dk_fw_string_std_string_dtor(&title);
    m->sp = (shared_ptr *)ui_fw_new(sizeof(shared_ptr));
    if (!m->sp)
        return 0;
    dk_make_sp(m->sp, g_parent, obj + VIEW_AT);
    return 1;
fail:
    dk_fw_string_std_string_dtor(&title);
    return 0;
}

dk_ui_menu *dk_ui_menu_new(dk_ui *ui, const dk_ui_menu_desc *d)
{
    uintptr_t owner = owner_of(ui);
    /* the menus of the core modules never unload: they are not recorded */
    int owned = ui != dk_ui_core_handle();
    if (!d)
        return 0;
    if (owned && !owner)
        return 0;
    if (owned && !ui_menu_unload_admit(owner))
        return 0;
    if (!g_parent) {
        g_parent = ui_fw_new(0xa0);
        if (!g_parent)
            return 0;
    }
    dk_ui_menu *m = (dk_ui_menu *)ui_fw_new(sizeof(dk_ui_menu));
    if (!m)
        return 0;
    m->d = d;
    m->kind = d->flags & (DK_UI_LIST | DK_UI_WIDE) ? K_LIST
              : d->flags & DK_UI_TEXT_PAGE         ? K_TEXT
                                                   : K_MENU;
    if (!build_menu(m, d))
        return 0; /* the partly built objects stay: the firmware heap is not given back */
    /* the menu keeps d, its fill and its arg until its owner unloads: menu_detach cuts them off then */
    if (owned)
        ui_menu_unload_record(m, owner);
    return m;
}

/* Fill again: the selection stays on the same row number when it can, or goes to the top (`top`). */
void ui_menu_refill(dk_ui_menu *m, int top)
{
    if (m->filling || !m->d)
        return;
    int sel = top ? 0 : (int)((CompactVerticalMenuView *)m->obj)->selected;
    dk_fw_menu_clear_items(m->obj);
    m->n = 0;
    m->filling = 1;
    if (m->d->fill)
        m->d->fill(m, m->d->arg);
    m->filling = 0;
    if (m->n == 0 && m->kind == K_LIST)
        ui_menu_add_item(
            m, "", 0,
            0); /* the hidden item of an empty list: m->n stays 0, so run_row ignores it */
    int count = rows_of(m->obj);
    if (count > 0) {
        if (sel >= count)
            sel = count - 1;
        if (sel < 0)
            sel = 0;
        ((void (*)(uint8_t *, uint32_t, uint32_t))vtable(m->obj)[7])(m->obj, (uint32_t)sel, 2);
    }
    ui_menu_invalidate(m);
}

int ui_menu_is_open(const dk_ui_menu *m)
{
    if (!m || !m->obj || m->kind == K_PANEL)
        return 0;
    const uint8_t *v = m->obj + VIEW_AT;
    return read_u32(v + offsetof(View, mgr)) != 0 && v[0x30] == 0;
}

int ui_menu_open(dk_ui_menu *m)
{
    if (!m || !m->obj || !m->d || m->kind == K_PANEL)
        return -1;
    ui_menu_refill(m, m->kind == K_TEXT &&
                          !ui_menu_is_open(m)); /* a text page opens at its first row */
    if (ui_menu_is_open(m))
        return 0;
    return dk_fw_view_view_controller_push(view_manager(), m->sp, 0) ? 0 : -1;
}

static void ui_refresh(dk_ui_menu *m)
{
    if (m && m->obj && m->d && m->kind != K_PANEL)
        ui_menu_refill(m, 0);
}

static void ui_select(dk_ui_menu *m, int row_)
{
    if (!m || !m->obj || !m->d || m->kind == K_PANEL || row_ < 0)
        return;
    ((CompactVerticalMenuView *)m->obj)->selected =
        (uint32_t)row_; /* the next fill puts the cursor there (clamped to the rows) */
    if (ui_menu_is_open(m))
        ui_menu_refill(m, 0);
}

void ui_menu_close(dk_ui_menu *m)
{
    if (!ui_menu_is_open(m))
        return;
    uint8_t *v = m->obj + VIEW_AT;
    ((void (*)(uint8_t *))vtable(v)[VT_CLOSE])(v);
}

int32_t dk_ui_menu_open(dk_ui_menu *m)
{
    return ui_menu_open(m);
}

void dk_ui_menu_close(dk_ui_menu *m)
{
    ui_menu_close(m);
}

void dk_ui_menu_select(dk_ui_menu *m, int32_t row)
{
    ui_select(m, (int)row);
}

void dk_ui_menu_refresh(dk_ui_menu *m)
{
    ui_refresh(m);
}

int32_t dk_ui_menu_is_open(const dk_ui_menu *m)
{
    return ui_menu_is_open(m);
}
