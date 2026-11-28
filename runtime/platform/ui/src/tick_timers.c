/* dk_ui_tick (tick_timers.h). */
#include <dk/platform/ui.h>
#include "dkrt.h"
#include "owner_unload.h"
#include "poll.h"
#include "tick.h"
#include "tick_timers.h"

/* ---- dk_ui_tick ------------------------------------------------------------------------------------------------------- */

/* The timers (tick.h). One function, ui_poll, is on the runtime's per-pass list (dkrt_poll_add) while any timer runs: the UI loop calls it
   in the UI task, the task of every UI callback. The runtime's block clock (1500 per second) times the periods; without one the passes
   of the UI loop (about 120 per second) do. */
static ui_ticks g_ticks;
static uint32_t g_passes;

static uint32_t tick_clock(uint32_t *per_s)
{
    uint32_t now = dkrt_blocks();
    if (now) {
        *per_s = 1500;
        return now;
    }
    *per_s = 120;
    return ++g_passes;
}

int32_t dk_ui_tick(dk_ui *ui, dk_ui_tick_fn *fn, void *arg, uint32_t period_ms)
{
    uint32_t per_s, now = tick_clock(&per_s);
    int r = ui_ticks_set(&g_ticks, owner_of(ui), fn, arg, period_ms, now);
    if (r == 0 && ui_ticks_active(&g_ticks) && ui_poll_start() != 0) {
        ui_ticks_set(&g_ticks, 0, fn, arg, 0, now);
        return -1;
    }
    return r;
}

uint32_t ui_tick_run(void)
{
    uint32_t per_s, now = tick_clock(&per_s);
    return ui_ticks_run(&g_ticks, now, per_s);
}

void ui_tick_drop_owner(uintptr_t owner)
{
    ui_ticks_remove_owner(&g_ticks, owner);
}
