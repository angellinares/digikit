/* The text input of core/ui (dk_ui_text_input): the checks (text_input.h) and the firmware's NameView. */
#ifndef DK_UI_NAME_VIEW_H
#define DK_UI_NAME_VIEW_H
#include <stdint.h>

/* The owner unloads: its pending text input keeps no callback. */
void ui_name_view_drop_owner(uintptr_t owner);

#endif
