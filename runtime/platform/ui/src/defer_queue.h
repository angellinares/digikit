/* The one queue of actions that wait for a key release in core/ui (the mechanism is key_defer.h). Its state is private: the per-pass poll runs and counts it, an owner that
   unloads drops its actions, and the views and the text input take the queue once, when they are set up. The queue starts the per-pass poll when it gets an action. */
#ifndef DK_UI_DEFER_QUEUE_H
#define DK_UI_DEFER_QUEUE_H
#include <stdint.h>
#include "key_defer.h"

/* The queue, for the owner of a view stack or a text input that queues its actions in it (set up on first use). */
ui_defer *ui_defer_queue_get(void);
/* Once per UI pass: run what is ready (the key state is the firmware's). */
void ui_defer_queue_run(void);
/* How many actions wait. */
uint32_t ui_defer_queue_pending(void);
/* The actions of `owner` go (it unloads). */
void ui_defer_queue_drop_owner(uintptr_t owner);

#endif
