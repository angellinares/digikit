/* The owner of what a module or a service file hands in, and the unload observer. `dk_ui_open` gives each owner a handle (the owner id of its record plus one); core/ui
   registers one observer with the runtime and, when an owner is unloaded, every owner of state in core/ui drops what it holds for it. */
#ifndef DK_UI_OWNER_UNLOAD_H
#define DK_UI_OWNER_UNLOAD_H
#include <stdint.h>
#include <dk/platform/ui.h>

/* The owner of what a module or a service file hands in: its handle, which dk_ui_open made from the owner id of its record (and dk_ui_core_handle for core modules). */
static inline uintptr_t owner_of(dk_ui *ui)
{
    return (uintptr_t)ui;
}

#endif
