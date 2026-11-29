/* The confirm and choice dialogs and the toast of core/ui (dk_ui_confirm, dk_ui_choice, dk_ui_toast). */
#ifndef DK_UI_DIALOG_WINDOWS_H
#define DK_UI_DIALOG_WINDOWS_H
#include <stdint.h>

/* The owner unloads: its open dialog keeps no answer function. */
void ui_dialog_windows_drop_owner(uintptr_t owner);

#endif
