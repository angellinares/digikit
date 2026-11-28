/* The one function core/ui keeps on the runtime's per-pass list (dkrt_poll_add): the UI loop calls it in the UI task, the task of every UI callback. It is on the list while a
   timer runs, a module view is open, an action waits for a key release or the stock SETTINGS list waits for a rebuild. */
#ifndef DK_UI_POLL_H
#define DK_UI_POLL_H
#include <stdint.h>
#include "key_defer.h"

/* On the per-pass list; -1 when the runtime has no room. */
int ui_poll_start(void);
/* The queue of actions that wait for a key release (it starts the poll when it gets one). */
ui_defer *ui_poll_defer(void);
void ui_poll_drop_owner(uintptr_t owner);

#endif
