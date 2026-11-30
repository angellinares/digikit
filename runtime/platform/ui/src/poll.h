/* The one function core/ui keeps on the runtime's per-pass list (dkrt_poll_add): the UI loop calls it in the UI task, the task of every UI callback. It is on the list while a
   timer runs, a module view is open, an action waits for a key release or the stock SETTINGS list waits for a rebuild or a retired menu waits for its release. */
#ifndef DK_UI_POLL_H
#define DK_UI_POLL_H
#include <stdint.h>

/* On the per-pass list; -1 when the runtime has no room. */
int ui_poll_start(void);

#endif
