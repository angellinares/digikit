/* The rows that modules add to the firmware's SETTINGS list (settings_rows.h holds the registry). */
#ifndef DK_UI_SETTINGS_LIST_H
#define DK_UI_SETTINGS_LIST_H
#include <stdint.h>

/* The stock list is built again once when the rows changed (the poll calls it). */
void ui_settings_list_pass(void);
int ui_settings_list_dirty(void);
void ui_settings_list_drop_owner(uintptr_t owner);

#endif
