#ifndef DK_DEBUG_HEAP_MONITOR_H
#define DK_DEBUG_HEAP_MONITOR_H

#include <stdint.h>

/* The opt-in heap monitor. While on, `heap_monitor_tick` samples the firmware heap every HEAP_MONITOR_INTERVAL blocks and logs HEAP_CHANGED when free,
 * largest or the flags differ from the last sample (and once when it is switched on). While off nothing is read. */
#define HEAP_MONITOR_INTERVAL                                                                      \
    750u /* blocks (1500 per second): 500 ms; the heap walk takes the firmware's mutex */

/* The monitor's ports: the heap read (`dk_debug_heap`: 3 words flags, free, largest; 0 or a negative code), the log (5 words), the block clock. A host test gives fakes. */
typedef struct HeapMonitorPorts {
    int32_t (*read)(uint32_t *out);
    void (*emit)(const uint32_t *args);
    uint32_t (*now)(void);
} HeapMonitorPorts;

void heap_monitor_init(const HeapMonitorPorts *ports);
void heap_monitor_enable(void);
void heap_monitor_disable(void);
int heap_monitor_is_on(void);
/* True once after each enable or disable, so the owner of the setting saves it. */
int heap_monitor_take_changed(void);
void heap_monitor_tick(void);

#endif
