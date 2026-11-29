/* The queue of actions that wait for a key release (defer_queue.h). */
#include "dk_fw_input.h"
#include "defer_queue.h"
#include "poll.h"

static ui_defer g_queue;

/* The key state for the actions that wait for a release: the firmware's key_down takes the code of the key event. */
static int key_is_down(void *unused, uint32_t code)
{
    (void)unused;
    return dk_fw_input_key_down(code) != 0;
}

/* The queue starts the per-pass poll when it gets an action. */
static int32_t queue_start(void *unused)
{
    (void)unused;
    return ui_poll_start();
}

ui_defer *ui_defer_queue_get(void)
{
    g_queue.start = queue_start;
    return &g_queue;
}

void ui_defer_queue_run(void)
{
    ui_defer_poll(&g_queue, key_is_down, 0);
}

uint32_t ui_defer_queue_pending(void)
{
    return ui_defer_pending(&g_queue);
}

void ui_defer_queue_drop_owner(uintptr_t owner)
{
    ui_defer_drop_owner(&g_queue, owner);
}
