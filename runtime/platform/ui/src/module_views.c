/* Module views: a module view is the stock View (the generated struct) and one word of ours behind it: its pool slot. view_pool.h holds no firmware; `g_view_fw` is its firmware side
   (push, close, invalidate), built as the dialogs are: a make_shared block, View::ctor, a copy of the View vtable with slot 2 (key) and 4 (draw) replaced. */
#include <stddef.h>
#include <dk/platform/ui.h>
#include "dk_fw_view.h"
#include "canvas_fw.h"
#include "fw_block.h"
#include "fw_operands.h"
#include "fw_view.h"
#include "module_views.h"
#include "owner_unload.h"
#include "defer_queue.h"
#include "poll.h"
#include "screen_event.h"
#include "std_fn.h"
#include "view_pool.h"

static ui_views g_views;

/* -- views -- */
/* A module view is the stock View (the generated struct, size 0x4c: the rule cf.view.struct.View) and one word of ours behind it: its pool slot. */
#define VIEW_SLOT_AT sizeof(View)
#define VIEW_OBJ_SIZE (sizeof(View) + sizeof(uint32_t))

/* Slot 4 of the view vtable: draw(this, Bitmap *). */
static void mv_draw(uint8_t *view, uint8_t *bitmap)
{
    ui_canvas_fw fw;
    dk_canvas c;
    ui_canvas_fw_for(&fw, bitmap);
    ui_canvas_bind(&c, &fw);
    ui_views_draw(&g_views, read_u32(view + VIEW_SLOT_AT), &c);
    ui_canvas_unbind();
}

/* Slot 2 of the view vtable: key(this, KeyEvent *): code at +0xc, flags at +0x10. Returns nonzero when the key is used. */
static uint32_t mv_key(uint8_t *view, uint8_t *ev)
{
    return (uint32_t)ui_views_key(&g_views, read_u32(view + VIEW_SLOT_AT), read_u32(ev + 0xc),
                                  read_u32(ev + 0x10));
}

/* The detach callback of the firmware view (registered through slot 16): the view left the stack. */
static void mv_detached(uint32_t slot)
{
    ui_views_gone(&g_views, slot);
}

/* The view left the stack: the sweep ran the detach callback. */
static void inv_view_detached(const uint32_t *any)
{
    mv_detached(any[0]);
}

/* Our own vtable: the View vtable (the vptr the constructor stored) copied, slot 2 (key) and 4 (draw) replaced. Slot 0 stays View's complete
   destructor and slot 1 its deleting one. One copy serves every module view. */
static uint32_t g_view_vt[VT_WORDS];

static void own_view_vtable(uint8_t *obj)
{
    uint32_t *old = (uint32_t *)vtable(obj);
    if (!g_view_vt[2]) {
        for (int i = 0; i < VT_WORDS; i++)
            g_view_vt[i] = old[i - 2];
        g_view_vt[2 + VT_PAINT] = (uint32_t)mv_draw;
        g_view_vt[2 + VT_KEY] = (uint32_t)mv_key;
    }
    *(uint32_t **)obj = &g_view_vt[2];
}

/* Make the firmware view for pool slot `slot` and push it, as the dialogs are: a make_shared block (0x10 control block, the object at +0x10, the
   control-block vtable of the stock ConfirmWindow, whose dispose calls slot 0 of the object and whose destroy frees the block), pushed on the view
   manager; our own count is released afterwards, so the firmware frees the view after its sweep. Opaque: a full-screen view hides the views below, an
   overlay does not. Returns the object as the opaque word, 0 when it could not be made. */
static uint32_t fwv_push(void *fw, uint32_t slot, int overlay)
{
    (void)fw;
    if (!fw_screens())
        return 0;
    uint8_t *blk = ui_new_block(VIEW_OBJ_SIZE, &fw_confirm_cb_vt);
    if (!blk)
        return 0;
    uint8_t *obj = blk + 0x10;
    dk_fw_view_view_ctor(obj, "dkview"); /* the name is kept by pointer: static */
    own_view_vtable(obj);
    *(uint32_t *)(obj + VIEW_SLOT_AT) = slot;
    ((View *)obj)->opaque = overlay ? 0 : 1; /* before the push: the push runs the relayout */
    fn f = ui_make_fn(slot, 0, inv_view_detached);
    ((void (*)(uint8_t *, fn *))vtable(obj)[VT_DETACH_ADD])(obj, &f);
    return ui_push_shared(blk) ? (uint32_t)obj : 0;
}

/* Flag the view for removal: slot 10 (close). [D] only flags; the sweep removes it. */
static void fwv_close(void *fw, uint32_t view)
{
    (void)fw;
    uint8_t *v = (uint8_t *)view;
    ((void (*)(uint8_t *))vtable(v)[VT_CLOSE])(v);
}

static void fwv_invalidate(void *fw, uint32_t view)
{
    (void)fw;
    dk_fw_view_invalidate((uint8_t *)view);
}

static int32_t fwv_poll_start(void *fw)
{
    (void)fw;
    return ui_poll_start();
}

static void fwv_emit(void *fw, uint32_t kind, uint32_t flags, uintptr_t owner, uint32_t a,
                     uint32_t b)
{
    (void)fw;
    emit_event(kind, flags, owner, a, b);
}

static const ui_view_fw g_view_fw = {0,         fwv_poll_start, fwv_push,
                                     fwv_close, fwv_invalidate, fwv_emit};

dk_ui_view *dk_ui_view_open(dk_ui *ui, const dk_ui_view_desc *d)
{
    if (!g_views.fw)
        ui_views_init(&g_views, &g_view_fw, ui_defer_queue_get());
    return (dk_ui_view *)ui_views_open(&g_views, owner_of(ui), d);
}

void dk_ui_view_close(dk_ui_view *v)
{
    if (g_views.fw)
        ui_views_close(&g_views, (uintptr_t)v);
}

void ui_module_views_poll(void)
{
    if (g_views.fw)
        ui_views_poll(&g_views);
}

uint32_t ui_module_views_used(void)
{
    return ui_views_used(&g_views);
}

void ui_module_views_drop_owner(uintptr_t owner)
{
    ui_views_close_owner(&g_views, owner);
}
