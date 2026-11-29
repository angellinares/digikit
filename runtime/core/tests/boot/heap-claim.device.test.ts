import { openSamples } from '@digi/dk-session/samples';
import { type Device } from '@digi/test-support';
import { expect, test } from 'vitest';
import { CARD_SYMBOLS } from '@digi/regression/runtime/card-symbols.ts';
import { cardRigs } from '@digi/regression/runtime/card-rig.ts';
import { deviceProfile } from '@digi/regression/runtime/device-data.ts';
import { devicesOf } from '@digi/regression/runtime/devices.ts';
import { liveMemory } from '@digi/regression/runtime/memory-cell.ts';
import { RT } from '@digi/regression/runtime/runtime-roots.ts';
import { loadPanelProject, ProjectLog, savePanelProject, type ProtocolRun } from '@digi/regression/runtime/project-kit.ts';

/**
 * The runtime's memory on a device whose file says `[memory] runtime_buffers = "heap"` (the others are not in this file's rigs, so the record names no device): the boot
 * claims the arena and the system package block from the firmware's heap, in one block, and a project load that follows still works. What only the firmware shows: the heap is
 * initialised and has a block at the hook (finding 162, section 6), and the sample pool and the project loader allocate from it after the claim. The claim's logic (one request,
 * zeroing, alignment, refusal) is a unit test of `memory/firmware_heap`, the package at the claimed base an assembly test of stage 1, the reader of the cell a host test.
 *
 * The source is read from `DKRT_MEM`, the cell the claim fills: the blocks are the runtime's own claim and no static of the runtime lies in them (the static reserve is not linked on
 * this device), the package follows the arena, and no guard is broken. The project is the stock one, with a sample in the pool: it is saved and loaded through the panel inside
 * `usb` (a card rig), ending on the project service's events (`test/project-user` brings the service onto the card), with no fault.
 */
const GUARD = 16;
const SLOT = 0;
/** The fixture that needs the project service (whose events end the save and the load); nothing of it is asserted. */
const USER = 'test/project-user';
const SAMPLE_DIR = 'heap-claim';
const ramp = (n: number) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + 7) & 255);

const heapDevice = (device: Device) => deviceProfile(device).memory?.runtime_buffers === 'heap';

cardRigs(
  'runtime memory from the firmware heap',
  {
    dsp: 'zero',
    roots: RT,
    symbols: [...CARD_SYMBOLS, 'DKRT_MEM'],
    initial: () => ({}),
    project: true,
    uploads: true,
    relaxFs: true,
    devices: devicesOf(heapDevice),
  },
  (h) => {
    test('the boot claims the arena and the package block from the heap, and a project with a sample in the pool loads', async () => {
      const rt = await h.load('heap-claim', { modules: [USER], selection: [h.mod(USER).name] });
      const { session } = rt;
      const usb: ProtocolRun = (f) => h.usb(rt, f);

      const claimed = await liveMemory(session, h.plan);
      const end = claimed.packageBase + claimed.packageLen;
      expect(claimed.arenaBase, 'the arena is claimed').not.toBe(0);
      expect(claimed.packageBase, 'the package block follows the arena in the one claimed block').toBe(
        claimed.arenaBase + claimed.arenaLen + 3 * GUARD,
      );
      const statics = Object.entries(h.plan.symbols).filter(
        ([k, a]) => k.startsWith('core/runtime@') && a >= claimed.arenaBase - GUARD && a < end + GUARD,
      );
      expect(statics, 'no static of the runtime lies in the claimed block: its source is the heap').toEqual([]);
      expect(claimed.broken, 'no guard is broken after the boot').toBe(0);

      // a sample in the pool, then the project's save and load; the load allocates from the same heap
      await usb(async (dk) => {
        const samples = openSamples('stock-rpc', { session: dk, hashOf: () => 0 });
        await samples.mkdir(SAMPLE_DIR);
        const bytes = ramp(48_000);
        await samples.put(SAMPLE_DIR, { name: 'tone.wav', bytes, stored: bytes, kind: 'unchanged' });
      });
      const log = await ProjectLog.openBoot(usb, rt.clock);
      const saved = await savePanelProject(rt, { events: log, from: SLOT });
      expect(saved!.args[3], 'the save is ok').toBe(0);
      const loaded = await loadPanelProject(rt, { events: log });
      expect(loaded!.args[3], 'the load is ok').toBe(0);

      const after = await liveMemory(session, h.plan);
      expect(after.broken, 'no guard is broken after the load').toBe(0);
      expect(after.arenaBase, 'the claim did not move').toBe(claimed.arenaBase);
      await session.expectNoFault('project with a sample loaded on the heap device');
    }, 900_000);
  },
);
