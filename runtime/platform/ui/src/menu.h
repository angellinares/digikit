/* The menus of core/ui: the menu object, its rows and the firmware offsets of a list. The files that share it are menu.c (build, fill, open), menu_rows.c (rows and their
   items), menu_list.c (the own vtables of a list and a text page, check marks) and menu_unload.c (what an unloading owner's menus go through). */
#ifndef DK_UI_MENU_H
#define DK_UI_MENU_H
#include <stdint.h>
#include <dk/platform/ui.h>
#include "dk_fw_string.h"

#define CMP_FONT_AT 0x94 /* CompactVerticalMenuView: the font object itself */
#define POP_PANEL_AT 0x380
#define POP_EXT_AT 0x548 /* our word behind a popout view: the dk_ui_menu */

enum { K_MENU, K_TEXT, K_LIST, K_PANEL };
enum { R_ACTION, R_SUBMENU, R_TEXT, R_TOGGLE, R_VALUE };

typedef struct row {
    uint8_t kind;
    dk_ui_action_fn *fn;
    void *ctx;
    int arg;
    int *value;
    int min, max;
    dk_ui_menu *sub;
} row;

struct dk_ui_menu {
    const dk_ui_menu_desc *d;
    uint8_t *obj;   /* the Menu object; the View sub-object is at +0x38 */
    shared_ptr *sp; /* kept for the session; in the firmware heap */
    uint8_t *font;
    uint8_t kind;
    uint8_t filling;
    dk_ui_menu *owner; /* a panel: its list */
    dk_ui_menu *panel; /* a list: its side panel */
    row *rows;
    int n, cap;
};

/* Marks the menu's view for a redraw. */
void ui_menu_invalidate(dk_ui_menu *m);
/* Fill again: the selection stays on the same row number when it can, or goes to the top (`top`). */
void ui_menu_refill(dk_ui_menu *m, int top);
int ui_menu_open(dk_ui_menu *m);
void ui_menu_close(dk_ui_menu *m);
int ui_menu_is_open(const dk_ui_menu *m);
/* One firmware MenuItem for row `i` (menu_rows.c). */
void ui_menu_add_item(dk_ui_menu *m, const char *text, int i, int with_value);
/* The own View vtable of a list and of a text page (menu_list.c); 0 when the stock slots are not the thunks that were expected. */
int ui_list_vtable_own(uint8_t *obj);
int ui_text_vtable_own(uint8_t *obj);

#endif
