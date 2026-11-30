/* The menus of an unloading owner: the table that records which owner built which menu (menu_owners.h) with the operations it makes on the menu objects. */
#ifndef DK_UI_MENU_UNLOAD_H
#define DK_UI_MENU_UNLOAD_H
#include <stdint.h>

/* Watch for unloads: the table and its operations are set up once. */
void ui_menu_unload_init(void);
/* Is there room for a menu of `owner`? When not, said once as a log event. */
int ui_menu_unload_admit(uintptr_t owner);
/* `menu` belongs to `owner`: it is detached when the owner unloads. */
void ui_menu_unload_record(void *menu, uintptr_t owner);
/* The owner unloads: detach its menus and queue them for release. Returns how many. */
uint32_t ui_menu_unload_detach(uintptr_t owner);
/* On each UI poll: release the retired menus whose view only core/ui still references. */
void ui_menu_unload_sweep(void);
/* Retired menus that still wait (the UI poll stays on the per-pass list while there are any). */
uint32_t ui_menu_unload_pending(void);

#endif
