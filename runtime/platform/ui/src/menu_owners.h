/* The owners of the menus that modules built (`dk_ui_menu_new`): one table that records which module owns which menu, and what happens to a module's menus when
   the module unloads. No firmware here: everything that touches a menu object goes through `ui_menu_ops`, which menu_unload.c implements and the host test fakes
   (runtime/platform/ui/host/tests/menu_owners.rs).

   A menu is a firmware view and a shared_ptr that is never freed (the firmware heap is not given back: a later stage releases them), but what it holds of the module is
   cut when the owner unloads: the descriptor, `fill`, `arg` and every row callback and value pointer point into the module's memory, which is freed. So an unloaded
   owner's menu is DETACHED: closed if it is open, cut off from the module's code and data, unlinked from the submenu rows of other menus that were recorded too. The walk covers recorded menus only: a core menu's submenu row (for example g_set[k]) keeps its pointer to the detached
   menu, which is harmless because the detached menu's `d` is NULL, so `ui_open` returns -1 and the row opens nothing. Its slot is then free again,
   because nothing ever touches the menu's record through the table again; the view it leaves behind is inert. */
#ifndef DK_UI_MENU_OWNERS_H
#define DK_UI_MENU_OWNERS_H
#include <stdint.h>

/* Menus of unloadable owners that can exist at once (the menus of an owner that is gone do not count). */
#define UI_MENU_SLOTS 48

/* What the table asks of the menu objects. `ctx` is passed back to each call. */
typedef struct ui_menu_ops {
    void *ctx;
    /* Close the menu if it is open (the firmware removes the view later). */
    void (*close)(void *ctx, void *menu);
    /* Cut the menu off from the module: none of its descriptor, callbacks or value pointers is used or called after this. */
    void (*cut)(void *ctx, void *menu);
    /* Remove the submenu rows of `menu` that open `gone`. */
    void (*unlink)(void *ctx, void *menu, void *gone);
    /* The menu stays in the firmware heap: told once per detached menu. */
    void (*leaked)(void *ctx, uintptr_t owner, void *menu);
} ui_menu_ops;

typedef struct ui_menu_slot {
    void *menu; /* 0: free */
    uintptr_t owner;
} ui_menu_slot;

typedef struct ui_menu_owners {
    ui_menu_slot slot[UI_MENU_SLOTS];
    const ui_menu_ops *ops;
} ui_menu_owners;

void ui_menu_owners_init(ui_menu_owners *p, const ui_menu_ops *ops);

/* Is there a free slot? Asked before a menu is built, so that a menu that cannot be recorded is not made. */
int ui_menu_owners_has_room(const ui_menu_owners *p);

/* `menu` belongs to `owner` (an owner handle, never 0). 0, or -1 when `menu` or `owner` is 0, or the table is full. A menu that is recorded already keeps its first owner. */
int ui_menu_owners_record(ui_menu_owners *p, void *menu, uintptr_t owner);

/* The owner unloads: detach each of its menus (close, cut, unlink from the others, tell) and free their slots. Returns how many. Owner 0 and an owner with no menu: 0. */
uint32_t ui_menu_owners_detach(ui_menu_owners *p, uintptr_t owner);

/* Menus recorded (not yet detached). */
uint32_t ui_menu_owners_used(const ui_menu_owners *p);

#endif
