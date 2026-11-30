/* Host test of the detach of a module's menus in core/ui: the owner table (menu_owners.c) running the real operations of menu_unload.c (`menu_ops_cut`, `menu_ops_unlink`) on real menu structs,
   then the entry points a firmware view or a stale row can still reach (run_row, adjust_row, draw_row, ui_menu_refill, ui_menu_open, list_key, list_paint). The menu files (menu.c, menu_rows.c, menu_list.c, menu_unload.c) are included, so their statics are
   called as they are; the firmware's functions (dk_fw_*) and the runtime's (dkrt_*) are counted fakes. Only the close of an open view is the test's own function in the ops table: it
   goes through a vtable word of the firmware, which is 32 bits (menu_ops_close is one line over it). The exported names of those files are renamed, because the other tests of this library link the
   fake SDK of src/lib.rs under the same names. Menus are built by hand: building a firmware view needs the firmware's constructors. */
#pragma GCC diagnostic ignored "-Wpointer-to-int-cast"
#pragma GCC diagnostic ignored "-Wint-to-pointer-cast"
#pragma GCC diagnostic ignored "-Wvoid-pointer-to-int-cast"
#pragma GCC diagnostic ignored "-Wunused-parameter"
#pragma GCC diagnostic ignored "-Wunused-function"
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#define dk_ui_choice det_ui_choice
#define dk_ui_choice_at det_ui_choice_at
#define dk_ui_confirm det_ui_confirm
#define dk_ui_core_handle det_ui_core_handle
#define dk_ui_menu_add_action det_ui_menu_add_action
#define dk_ui_menu_add_submenu det_ui_menu_add_submenu
#define dk_ui_menu_add_text det_ui_menu_add_text
#define dk_ui_menu_add_toggle det_ui_menu_add_toggle
#define dk_ui_menu_add_value det_ui_menu_add_value
#define dk_ui_menu_check det_ui_menu_check
#define dk_ui_menu_checked det_ui_menu_checked
#define dk_ui_menu_close det_ui_menu_close
#define dk_ui_menu_is_open det_ui_menu_is_open
#define dk_ui_menu_new det_ui_menu_new
#define dk_ui_menu_open det_ui_menu_open
#define dk_ui_menu_refresh det_ui_menu_refresh
#define dk_ui_menu_select det_ui_menu_select
#define dk_ui_open det_ui_open
#define dk_ui_settings_row det_ui_settings_row
#define dk_ui_stock_row det_ui_stock_row
#define dk_ui_text_input det_ui_text_input
#define dk_ui_tick det_ui_tick
#define dk_ui_toast det_ui_toast
#define dk_ui_view_close det_ui_view_close
#define dk_ui_view_open det_ui_view_open
#define ui_settings_menu_gone det_settings_menu_gone
#define ui_settings_rows_tail det_settings_rows_tail
#define dk_log_event det_log_event
#define dk_make_sp det_make_sp
#define dk_ui_view_keys det_view_keys
#define dkrt_blocks det_blocks
#define dkrt_ctx_owner det_ctx_owner
#define dkrt_phase det_phase
#define dkrt_poll_add det_poll_add
#define dkrt_poll_remove det_poll_remove
#define dkrt_record_name det_record_name
#define dkrt_unload_observer_add det_unload_observer_add

#include "../../../src/std_fn.c"
#define ui_sp_use real_sp_use
#include "../../../src/fw_block.c"
#undef ui_sp_use
/* the view's strong count lives in firmware memory: the test's fake answers for it */
#define ui_sp_use det_sp_use
uint32_t det_sp_use(const shared_ptr *sp);
#include "../../../src/menu_unload.c"
#include "../../../src/menu_rows.c"
#include "../../../src/menu_list.c"
#include "../../../src/menu.c"

/* The owner handle of the core modules (owner_unload.c is not included: its unload observer reaches every owner of state of core/ui). */
dk_ui *dk_ui_core_handle(void)
{
    static int token;
    return (dk_ui *)&token;
}

static struct {
    int draw_boxes, clears, pushes, invalidates;
    int stock_keys, stock_paints;
    int actions, changes, backs, fills, closes;
    int sp_releases, frees, views_freed;
    uint32_t events[8][5];
    int n_events;
} det;

uint32_t det_stock_key(uint8_t *view, uint8_t *ev);
void det_stock_paint(uint8_t *view, uint8_t *canvas);

/* ---- the menus under test ---------------------------------------------------------------------------------------------- */
#define DET_MENUS 4
#define DET_ROWS 4
static dk_ui_menu *menus[DET_MENUS];
static uint8_t is_open[DET_MENUS];
static int value_a = 1, value_b = 3;
static uint32_t use[DET_MENUS]; /* the strong count of each menu's view */

static void det_fill(dk_ui_menu *m, void *arg)
{
    det.fills++;
}
static int det_back(void *arg)
{
    det.backs++;
    return 1;
}
static const dk_ui_menu_desc det_desc = {
    .name = "det", .title = "DET", .flags = 0, .fill = det_fill, .back = det_back};
static void det_action(void *ctx, int32_t arg)
{
    det.actions++;
}
static void det_changed(void *ctx, int32_t arg)
{
    det.changes++;
}

static int index_of(void *menu)
{
    for (int i = 0; i < DET_MENUS; i++)
        if (menus[i] == menu)
            return i;
    return -1;
}
static void det_close(void *ctx, void *menu)
{
    int i = index_of(menu);
    if (!is_open[i]) /* as ui_close: a closed menu is left alone */
        return;
    det.closes++;
    is_open[i] = 0;
}
/* The real cut and unlink of menu_unload.c; only the close is the test's. */
static const ui_menu_ops det_ops = {
    0, det_close, menu_ops_cut, menu_ops_unlink, menu_ops_retire, menu_ops_idle, menu_ops_release};

void dt_reset(void)
{
    for (int i = 0; i < DET_MENUS; i++) {
        if (menus[i]) {
            free(menus[i]->obj);
            free(menus[i]->rows);
            free(menus[i]->sp);
            if (menus[i]->panel) {
                free(menus[i]->panel->rows);
                free(menus[i]->panel);
            }
            free(menus[i]);
        }
        menus[i] = 0;
        use[i] = 0;
        is_open[i] = 0;
    }
    memset(&det, 0, sizeof det);
    value_a = 1;
    value_b = 3;
    memset(&g_menu_owners, 0, sizeof g_menu_owners);
    ui_menu_owners_init(&g_menu_owners, &det_ops);
    g_list_stock_key = (uintptr_t)det_stock_key;
    g_list_stock_paint = (uintptr_t)det_stock_paint;
}

/* Menu `i` of kind K_MENU with an action, a toggle, a value and (when `sub` is not -1) a submenu row to menu `sub`; recorded under `owner` unless that is 0 (a core menu). */
void dt_new(int i, uintptr_t owner, int sub)
{
    dk_ui_menu *m = calloc(1, sizeof *m);
    m->d = &det_desc;
    m->obj = calloc(1, 0x600);
    m->font = (uint8_t *)1;
    m->kind = K_MENU;
    m->rows = calloc(DET_ROWS, sizeof(row));
    m->cap = DET_ROWS;
    m->rows[0] = (row){.kind = R_ACTION, .fn = det_action};
    m->rows[1] = (row){.kind = R_TOGGLE, .fn = det_changed, .value = &value_a};
    m->rows[2] = (row){.kind = R_VALUE, .fn = det_changed, .value = &value_b, .min = 0, .max = 10};
    m->rows[3] = (row){.kind = R_SUBMENU, .sub = sub >= 0 ? menus[sub] : 0};
    m->n = DET_ROWS;
    *(dk_ui_menu **)(m->obj + POP_EXT_AT) = m;
    ((MenuWithPopoutSideBarsView *)m->obj)->active = (uint32_t)(uintptr_t)m->obj;
    m->sp = calloc(1, sizeof(shared_ptr));
    use[i] = 1; /* never opened: only our reference */
    menus[i] = m;
    if (owner)
        ui_menu_owners_record(&g_menu_owners, m, owner);
}
/* A side panel with two rows (its own allocations are released with the menu). */
void dt_add_panel(int i)
{
    dk_ui_menu *pm = calloc(1, sizeof *pm);
    pm->kind = K_PANEL;
    pm->rows = calloc(2, sizeof(row));
    pm->cap = 2;
    pm->n = 2;
    menus[i]->panel = pm;
}
void dt_set_use(int i, uint32_t n)
{
    use[i] = n;
}
uint32_t dt_sweep(void)
{
    ui_menu_unload_sweep();
    return ui_menu_unload_pending();
}
int dt_pending(void)
{
    return (int)ui_menu_unload_pending();
}
int dt_sp_releases(void)
{
    return det.sp_releases;
}
int dt_frees(void)
{
    return det.frees;
}
int dt_views_freed(void)
{
    return det.views_freed;
}
int dt_has_allocs(int i)
{
    const dk_ui_menu *m = menus[i];
    return m->sp || m->rows || m->panel || m->obj;
}
void dt_set_open(int i)
{
    is_open[i] = 1;
}
int dt_is_open(int i)
{
    return is_open[i];
}
uint32_t dt_detach(uintptr_t owner)
{
    return ui_menu_owners_detach(&g_menu_owners, owner);
}

/* the entry points of the firmware's items and views */
void dt_run(int i, int row_)
{
    run_row(menus[i], row_);
}
void dt_adjust(int i, int row_, int delta)
{
    adjust_row(menus[i], row_, delta);
}
void dt_draw(int i, int row_)
{
    draw_row(menus[i], row_, 0, 0, 0);
}
void dt_refill(int i)
{
    ui_menu_refill(menus[i], 0);
}
int dt_ui_open(int i)
{
    return ui_menu_open(menus[i]);
}
/* A key on the list view of menu `i`: `id` (index into the key table) and the release flag. */
uint32_t dt_key(int i, int key_index, int release)
{
    uint8_t ev[0x20];
    uint32_t id = det_view_keys[key_index], fl = release ? KEYFL_RELEASE : KEYFL_PRESS;
    memset(ev, 0, sizeof ev);
    memcpy(ev + 0xc, &id, 4);
    memcpy(ev + 0x10, &fl, 4);
    return list_key(menus[i]->obj + VIEW_AT, ev);
}
void dt_paint(int i)
{
    list_paint(menus[i]->obj + VIEW_AT, 0);
}

int dt_rows(int i)
{
    return menus[i]->n;
}
int dt_has_desc(int i)
{
    return menus[i]->d != 0;
}
int dt_has_sub(int i, int row_)
{
    return menus[i]->rows[row_].sub != 0;
}
int dt_value_a(void)
{
    return value_a;
}
int dt_value_b(void)
{
    return value_b;
}
int dt_actions(void)
{
    return det.actions;
}
int dt_changes(void)
{
    return det.changes;
}
int dt_backs(void)
{
    return det.backs;
}
int dt_fills(void)
{
    return det.fills;
}
int dt_closes(void)
{
    return det.closes;
}
int dt_draw_boxes(void)
{
    return det.draw_boxes;
}
int dt_clears(void)
{
    return det.clears;
}
int dt_pushes(void)
{
    return det.pushes;
}
int dt_stock_keys(void)
{
    return det.stock_keys;
}
int dt_stock_paints(void)
{
    return det.stock_paints;
}
int dt_events(void)
{
    return det.n_events;
}
uint32_t dt_event(int i, int word)
{
    return det.events[i][word];
}

/* ---- fakes of what the menu files call ------------------------------------------------------------------------------------------ */
const uint32_t det_view_keys[6] = {1, 2, 3, 4,
                                   0, 1}; /* YES, LEVEL_PUSH, NO, RIGHT, press bit, release bit */
void det_log_event(uint32_t kind, uint32_t flags, const uint32_t *a)
{
    if (det.n_events < 8) {
        det.events[det.n_events][0] = kind;
        memcpy(&det.events[det.n_events][1], a, 4 * sizeof(uint32_t));
    }
    det.n_events++;
}
void det_make_sp(shared_ptr *out, uint8_t *parent, uint8_t *view)
{
}
uint32_t det_blocks(void)
{
    return 0;
}
int32_t det_ctx_owner(uintptr_t ctx)
{
    return 0;
}
uint32_t det_phase(void)
{
    return 0;
}
int32_t det_poll_add(uintptr_t f)
{
    return 0;
}
void det_poll_remove(uintptr_t f)
{
}
int32_t det_record_name(uint32_t owner, uint8_t *out)
{
    return -1;
}
int32_t det_unload_observer_add(uintptr_t f)
{
    return 0;
}
uint32_t det_stock_key(uint8_t *view, uint8_t *ev)
{
    det.stock_keys++;
    return 7;
}
void det_stock_paint(uint8_t *view, uint8_t *canvas)
{
    det.stock_paints++;
}

void dk_fw_draw_fill_rect(uint8_t *bitmap, int32_t x0, int32_t y0, int32_t x1, int32_t y1,
                          int32_t color)
{
}
void dk_fw_draw_invert_rect(uint8_t *bitmap, int32_t x0, int32_t y0, int32_t x1, int32_t y1,
                            int32_t color)
{
}
uint32_t dk_fw_input_key_down(uint32_t key)
{
    return 0;
}
void dk_fw_mem_free(uint8_t *p)
{
    det.frees++;
    free(p);
}
uint8_t *dk_fw_mem_new(uint32_t size)
{
    return calloc(1, size);
}
const uint8_t dk_fw_menu_settings_vtable = 0;
void dk_fw_menu_add_item(uint8_t *menu, uint8_t *item)
{
}
void dk_fw_menu_check(uint8_t *menu, int32_t index)
{
}
void dk_fw_menu_clear_items(uint8_t *menu)
{
    det.clears++;
}
uint8_t dk_fw_menu_is_checked(uint8_t *menu, int32_t index)
{
    return 0;
}
void dk_fw_menu_item_builder(uint8_t *item, const char *label, const std_function *action,
                             const uint8_t *icon, const std_function *fn4)
{
}
void dk_fw_menu_popout_ctor(uint8_t *this, const char *name, uint32_t reserve, uint8_t has_left,
                            uint8_t has_right, uint8_t sub_rows)
{
}
uint32_t dk_fw_menu_popout_set_active(uint8_t *this, uint8_t *part)
{
    return 0;
}
void dk_fw_menu_set_title(uint8_t *view, const uint32_t *title)
{
}
void dk_fw_menu_settings_list_rebuild(uint8_t *menu)
{
}
void dk_fw_menu_uncheck(uint8_t *menu, int32_t index)
{
}
void dk_fw_menu_vertical_menu_view_ctor(uint8_t *this, const char *name, uint32_t reserve,
                                        const uint32_t *title, const uint8_t *icon)
{
}
const uint8_t dk_fw_menu_settings_list_system_icon_ref = 0;
const uint8_t dk_fw_menu_vertical_menu_view_ctor_font_ref = 0;
uint32_t det_sp_use(const shared_ptr *sp)
{
    for (int i = 0; i < DET_MENUS; i++)
        if (menus[i] && menus[i]->sp == sp)
            return use[i];
    return 0;
}
/* The real release drops our count and, as the last one, destroys the view (its deleting destructor frees the object). */
void dk_fw_string_shared_ptr_release(uint32_t *ctl)
{
    shared_ptr *sp = (shared_ptr *)((uint8_t *)ctl - offsetof(shared_ptr, ctl));
    det.sp_releases++;
    for (int i = 0; i < DET_MENUS; i++) {
        if (menus[i] && menus[i]->sp == sp && use[i] == 1) {
            use[i] = 0;
            free(menus[i]->obj);
            det.views_freed++;
            return;
        }
    }
}
void dk_fw_string_std_string_ctor(uint32_t *s, const char *cstr, const uint8_t *alloc)
{
}
void dk_fw_string_std_string_dtor(uint32_t *s)
{
}
const uint8_t dk_fw_text_font_large = 0;
int32_t dk_fw_text_draw(uint8_t *bitmap, uint8_t *font, int32_t x, int32_t y, int32_t maxw,
                        const char *s)
{
    return 0;
}
int32_t dk_fw_text_draw_box(uint8_t *bitmap, uint8_t *font, int32_t x, int32_t y, int32_t align,
                            int32_t arg6, const char *prefix, const char *fmt, ...)
{
    det.draw_boxes++;
    return 0;
}
int32_t dk_fw_text_draw_fmt(uint8_t *bitmap, uint8_t *font, int32_t x, int32_t y, uint32_t flags,
                            const char *fmt, ...)
{
    return 0;
}
int32_t dk_fw_text_width(uint8_t *fontdata, int32_t maxlen, const uint32_t *str)
{
    return 0;
}
uint8_t *dk_fw_view_brain_instance(void)
{
    static uint8_t b[8];
    return b;
}
uint8_t *dk_fw_view_brain_view_manager(uint8_t *brain)
{
    static uint8_t m[8];
    return m;
}
void dk_fw_view_invalidate(uint8_t *view)
{
    det.invalidates++;
}
uint32_t dk_fw_view_view_controller_push(uint8_t *mgr, const shared_ptr *sp, uint32_t exclusive)
{
    det.pushes++;
    return 1;
}
void dk_fw_view_view_ctor(uint8_t *this, const char *name)
{
}
void dk_fw_window_confirm_ctor(uint8_t *this, const uint32_t *title, const uint32_t *text,
                               const std_function *cb, uint8_t flag)
{
}
void dk_fw_window_multichoice_ctor(uint8_t *this, const uint32_t *items_vector,
                                   const uint32_t *title, const std_function *cb, uint8_t vertical)
{
}
void dk_fw_window_name_ctor(uint8_t *this, const uint32_t *prompt, const uint32_t *initial,
                            int32_t number, int32_t maxlen, uint8_t show_number,
                            const uint32_t *number_fmt, const std_function *done)
{
}
void dk_fw_window_toast(uint8_t *ui_states, const char *fmt, ...)
{
}
uint8_t *dk_fw_window_ui_states(void)
{
    return 0;
}
const uint8_t fw_confirm_cb_vt = 0;
const uint8_t fw_choice_cb_vt = 0;
const uint8_t fw_name_cb_vt = 0;
