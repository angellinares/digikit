/* The opt-in heap monitor (heap-monitor.h): the state, the sampling rate and the change test. */
#include "heap-monitor.h"

static HeapMonitorPorts ports;
static uint8_t on, changed, has_sample;
static uint32_t last[3];
static uint32_t next_due;

void heap_monitor_init(const HeapMonitorPorts *p)
{
    ports.read = p->read;
    ports.emit = p->emit;
    ports.now = p->now;
    on = changed = has_sample = 0;
}

void heap_monitor_enable(void)
{
    if (on)
        return;
    on = 1;
    changed = 1;
    has_sample = 0;
    next_due = ports.now(); /* the first sample is due at once */
}

void heap_monitor_disable(void)
{
    if (!on)
        return;
    on = 0;
    changed = 1;
}

int heap_monitor_is_on(void)
{
    return on;
}

int heap_monitor_take_changed(void)
{
    int c = changed;
    changed = 0;
    return c;
}

void heap_monitor_tick(void)
{
    uint32_t t, s[3], args[5];
    if (!on)
        return;
    t = ports.now();
    if ((int32_t)(t - next_due) < 0)
        return;
    next_due = t + HEAP_MONITOR_INTERVAL;
    if (ports.read(s) != 0)
        return;
    if (has_sample && s[0] == last[0] && s[1] == last[1] && s[2] == last[2])
        return;
    has_sample = 1;
    last[0] = s[0];
    last[1] = s[1];
    last[2] = s[2];
    args[0] = s[0];
    args[3] = 0;
    args[4] = 0;
    args[1] = s[1];
    args[2] = s[2];
    ports.emit(args);
}
