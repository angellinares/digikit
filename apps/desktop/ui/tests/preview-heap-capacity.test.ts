// The preview's simulated CAPACITY follows the device file: a HEAP row only on a device whose runtime memory is the firmware heap, as the runtime answers.
import { expect, it } from 'vitest';
import { registry, runtimeDeviceIds } from '@digi/workbench-core/data/device-profiles.ts';
import { heapCapacity } from '../preview/heap-capacity';

it.each(runtimeDeviceIds)('%s has a HEAP row exactly when its runtime memory is the firmware heap', (device) => {
  const { HEAP } = heapCapacity(device);
  if (registry.get(device).runtimeBuffers === 'heap') {
    expect(HEAP?.limit).toBeGreaterThan(0);
    expect(HEAP!.used).toBeLessThanOrEqual(HEAP!.limit);
    expect(HEAP!.largest).toBeLessThanOrEqual(HEAP!.limit - HEAP!.used);
  } else expect(HEAP).toBeUndefined();
});
