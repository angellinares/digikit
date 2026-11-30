import { type Device } from '@digi/test-support';
import { expect, test } from 'vitest';
import { CARD_SYMBOLS } from '@digi/regression/runtime/card-symbols.ts';
import { cardRigs } from '@digi/regression/runtime/card-rig.ts';
import { deviceProfile } from '@digi/regression/runtime/device-data.ts';
import { devicesOf, FIRMWARE } from '@digi/regression/runtime/devices.ts';
import { patchkit } from '@digi/regression/runtime/patchkit.ts';
import { word } from '@digi/regression/runtime/guest-access.ts';
import { systemPackagePlacedBytes } from '@digi/regression/runtime/system-package.ts';
import { memoryLayout, liveHeapRange, liveMemory } from '@digi/regression/runtime/memory-cell.ts';
import { RT } from '@digi/regression/runtime/runtime-roots.ts';

/**
 * The runtime's memory on a device whose file says `[memory] runtime_buffers = "heap"` (the others are not in this file's rigs): the boot's claim is served by the firmware's heap.
 * What only the firmware shows is that its allocator answers at the hook with a block that lies in its heap range. The claim's logic (one request, zeroing, alignment, refusal,
 * the layout of the guards) is a unit test of `memory`, the package at the claimed base an assembly test of stage 1, the reader of the cell a host test.
 *
 * The source is read from `DKRT_MEM`: the ARENA and PACKAGE blocks are not empty and lie inside the heap range that the allocator's descriptor gives, no static of the runtime lies in
 * them (the static reserve is not linked on this device), and the guards of each block are whole. The two blocks are separate claims (the arena at boot, the package when stage 1 has read
 * its header), so they need not be adjacent; the PACKAGE block is the package's own need rounded up to 16, not a build constant.
 */
const heapDevice = (device: Device) => deviceProfile(device).memory?.runtime_buffers === 'heap';

cardRigs(
  'runtime memory from the firmware heap',
  {
    dsp: 'zero',
    roots: RT,
    patchExec: patchkit,
    symbols: [...CARD_SYMBOLS, 'DKRT_MEM'],
    initial: () => ({}),
    devices: devicesOf(heapDevice),
  },
  (h) => {
    test('the ARENA and PACKAGE blocks lie in the firmware heap, no static reserve is linked and the guards are whole', async () => {
      const rt = await h.load('heap-claim', { modules: [], selection: [] });
      const { session } = rt;
      const memory = await liveMemory(session, h.plan);
      const [lo, hi] = await liveHeapRange(session, h.device, FIRMWARE[h.device]);

      for (const [name, base, len] of [
        ['ARENA', memory.arenaBase, memory.arenaLen],
        ['PACKAGE', memory.packageBase, memory.packageLen],
      ] as const) {
        expect(len, `${name} is not empty`).toBeGreaterThan(0);
        expect(base, `${name} starts in the heap`).toBeGreaterThanOrEqual(lo);
        expect(base + len, `${name} ends in the heap`).toBeLessThanOrEqual(hi);
      }
      expect(memory.packageLen, 'PACKAGE is the package\'s own need, rounded up to 16').toBe((systemPackagePlacedBytes() + 15) & ~15);
      const statics = Object.entries(h.plan.symbols).filter(
        ([k, a]) =>
          k.startsWith('core/runtime@') &&
          ((a >= memory.arenaBase && a < memory.arenaBase + memory.arenaLen) ||
            (a >= memory.packageBase && a < memory.packageBase + memory.packageLen)),
      );
      expect(statics, 'no static of the runtime lies in the claimed blocks: their source is the heap').toEqual([]);
      // the guards of both blocks are whole: one cache line of "memH" before and "memT" after each
      const { guard_bytes } = memoryLayout();
      for (const [name, base, len] of [
        ['ARENA', memory.arenaBase, memory.arenaLen],
        ['PACKAGE', memory.packageBase, memory.packageLen],
      ] as const) {
        for (let i = 0; i < guard_bytes; i += 4) {
          expect(await word(session, base - guard_bytes + i), `${name} head guard word ${i / 4}`).toBe(0x6d656d48);
          expect(await word(session, base + len + i), `${name} tail guard word ${i / 4}`).toBe(0x6d656d54);
        }
      }
      expect(Object.keys(h.plan.symbols).filter((k) => /DKRT_(ARENA|PKG)\b/.test(k)), 'the static reserve is absent').toEqual([]);
      expect(memory.broken, 'no guard is broken after the boot').toBe(0);
      await session.expectNoFault('boot with the claim from the heap');
    }, 300_000);
  },
);
