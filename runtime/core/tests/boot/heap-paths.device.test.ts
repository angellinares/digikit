import { openSamples } from '@digi/dk-session/samples';
import { type Device } from '@digi/test-support';
import { expect, test } from 'vitest';
import { CARD_SYMBOLS } from '@digi/regression/runtime/card-symbols.ts';
import { cardRigs } from '@digi/regression/runtime/card-rig.ts';
import { deviceProfile } from '@digi/regression/runtime/device-data.ts';
import { devicesOf } from '@digi/regression/runtime/devices.ts';
import { liveMemory } from '@digi/regression/runtime/memory-cell.ts';
import { RT } from '@digi/regression/runtime/runtime-roots.ts';
import { ProjectLog, savePanelProject, type ProtocolRun } from '@digi/regression/runtime/project-kit.ts';

/**
 * The firmware's own use of its heap with the runtime's block claimed, on a device whose file says `[memory] runtime_buffers = "heap"`: a sample upload to the pool, then a project
 * save through the panel, complete with no fault and no stray write. They exercise the firmware's allocations (the sample loader's buffers, the project copy of the save), which
 * draw on the heap that the runtime's block was taken from. The sample is not referenced by the project; nothing is asserted about the project's content.
 *
 * The heap-held project load is covered by core/runtime-lfo-tests lfo-shape-project. Open item: the sequence upload, save, load stalls the main loop on main's static layout too
 * (pre-existing, not caused by the heap layout; tracked separately), so no load follows the upload here.
 *
 * The save ends on the project service's events (`test/project-user` brings the service onto the card, `digikit/debug` serves its log). The uploads run inside `usb` (a card rig).
 */
const SLOT = 0;
/** The fixture that needs the project service (whose events end the save and the load); nothing of it is asserted. */
const USER = 'test/project-user';
/** The debug module answers the log commands the save and the load wait on. */
const DEBUG = 'digikit/debug';
const SAMPLE_DIR = 'heap-paths';
const ramp = (n: number) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + 7) & 255);

const heapDevice = (device: Device) => deviceProfile(device).memory?.runtime_buffers === 'heap';

cardRigs(
  'firmware heap use beside the runtime block',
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
    test('a sample upload and a project save complete with the block claimed', async () => {
      const rt = await h.load('heap-paths', { modules: [DEBUG, USER], selection: [DEBUG, USER].map((id) => h.mod(id).name) });
      const { session } = rt;
      const usb: ProtocolRun = (f) => h.usb(rt, f);
      const claimed = await liveMemory(session, h.plan);
      expect(claimed.arenaBase, 'the block is claimed').not.toBe(0);

      await usb(async (dk) => {
        const samples = openSamples('stock-rpc', { session: dk, hashOf: () => 0 });
        await samples.mkdir(SAMPLE_DIR);
        const bytes = ramp(48_000);
        await samples.put(SAMPLE_DIR, { name: 'tone.wav', bytes, stored: bytes, kind: 'unchanged' });
        expect((await samples.list(SAMPLE_DIR)).map((e) => e.name), 'the sample is in the pool').toContain('tone.wav');
      });
      const log = await ProjectLog.openBoot(usb, rt.clock);
      const saved = await savePanelProject(rt, { events: log, from: SLOT });
      expect(saved!.args[3], 'the save is ok').toBe(0);

      await session.expectNoFault('sample upload and project save on the heap device');
    }, 900_000);
  },
);
