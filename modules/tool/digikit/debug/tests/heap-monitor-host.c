#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "heap-monitor.c"

static uint32_t clk, reads;
static int32_t rc;
static uint32_t words[3];
static uint32_t events;
static uint32_t last[3];
static int32_t read_fn(uint32_t *out)
{
    reads++;
    if (rc)
        return rc;
    for (int i = 0; i < 3; i++)
        out[i] = words[i];
    return 0;
}
static void emit_fn(const uint32_t *a)
{
    events++;
    for (int i = 0; i < 3; i++)
        last[i] = a[i];
}
static uint32_t now_fn(void)
{
    return clk;
}

int main(void)
{
    char line[256];
    HeapMonitorPorts ports = {read_fn, emit_fn, now_fn};
    unsigned a, b, c;
    int r;
    heap_monitor_init(&ports);
    while (fgets(line, sizeof line, stdin)) {
        if (sscanf(line, "clock %u", &a) == 1)
            clk = a;
        else if (sscanf(line, "heap %u %u %u", &a, &b, &c) == 3) {
            words[0] = a;
            words[1] = b;
            words[2] = c;
        } else if (sscanf(line, "rc %d", &r) == 1)
            rc = (int32_t)r;
        else if (!strncmp(line, "enable", 6))
            heap_monitor_enable();
        else if (!strncmp(line, "disable", 7))
            heap_monitor_disable();
        else if (!strncmp(line, "tick", 4))
            heap_monitor_tick();
        else if (!strncmp(line, "state", 5))
            printf("state reads=%u events=%u last=%u,%u,%u on=%d changed=%d\n", reads, events,
                   last[0], last[1], last[2], heap_monitor_is_on(), heap_monitor_take_changed());
    }
    return 0;
}
