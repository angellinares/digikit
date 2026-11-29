/* dk_ui_tick: the timers of core/ui (tick.h) on the runtime's per-pass poll (poll.h). */
#ifndef DK_UI_TICK_TIMERS_H
#define DK_UI_TICK_TIMERS_H
#include <stdint.h>

/* Runs the timers that are due; how many timers are still set. */
uint32_t ui_tick_run(void);
void ui_tick_drop_owner(uintptr_t owner);

#endif
