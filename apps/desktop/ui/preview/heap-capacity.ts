// The firmware-heap row of the preview's simulated CAPACITY. The runtime reports HEAP only on a device whose runtime memory comes from the firmware heap
// (`[memory] runtime_buffers = "heap"` of its device file) and no row otherwise, so the fake reads the same device data and does the same.
import type { CapacityEntry } from '@digi/dk-session';
import { registry } from '@digi/workbench-core/data/device-profiles.ts';

const MiB = 1024 * 1024;

/** `{ HEAP }` for a device whose runtime memory is the firmware heap, else `{}`; `used` is what the runtime and the firmware hold (the fake's own figure). */
export function heapCapacity(device: string, used = 4 * MiB): Record<string, CapacityEntry> {
  if (registry.get(device).runtimeBuffers !== 'heap') return {};
  return { HEAP: { limit: 32 * MiB, used, largest: 32 * MiB - used } };
}
