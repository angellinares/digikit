import { describe, expect, test } from 'vitest';
import { deviceProfile } from '../runtime/device-data.ts';
import { FIRMWARE, selectDevices } from '../runtime/devices.ts';
import { guardPlan } from '../runtime/memaudit-kit.ts';
import type { RuntimePlan } from '../runtime/runtime-plan.ts';
import { freeRegions } from '../free-region-guard.ts';

const SIZE = 0x8_0000;
const plan = { writes: [] } as unknown as RuntimePlan;

describe('the memaudit guard protects the arena wherever the runtime claimed it', () => {
  for (const device of selectDevices()) {
    const source = deviceProfile(device).memory?.runtime_buffers ?? 'static';
    // a heap device's arena is in the firmware heap (no free region names it); a static device's lies inside a free region
    const lo =
      source === 'heap'
        ? 0x4500_0010
        : freeRegions(device, FIRMWARE[device]).find((r) => r.hi - r.lo > 2 * SIZE)!.lo + 0x1000;
    const module = { name: 'm', cf_base: lo + 0x1000, cf_size: 0x80 };

    test(`${device} (${source}): the arena minus a module block is protected and labelled, the block is not`, () => {
      const { protect } = guardPlan(device, FIRMWARE[device], plan, [module], [lo, lo + SIZE]);
      const arena = protect.filter((r) => r.label === 'arena').sort((a, b) => a.lo - b.lo);
      expect(arena.map((r) => [r.lo, r.hi])).toEqual([
        [lo, module.cf_base],
        [module.cf_base + module.cf_size, lo + SIZE],
      ]);
      expect(protect.some((r) => r.lo < module.cf_base + module.cf_size && module.cf_base < r.hi)).toBe(false);
    });
  }
});
