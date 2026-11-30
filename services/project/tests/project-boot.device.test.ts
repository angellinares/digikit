import { expect, test } from 'vitest';
import { pollUntil } from '@digi/test-support';
import { CARD_SYMBOLS } from '@digi/regression/runtime/card-symbols.ts';
import { cardRigs } from '@digi/regression/runtime/card-rig.ts';
import { RT } from '@digi/regression/runtime/runtime-roots.ts';
import { devicesOf } from '@digi/regression/runtime/devices.ts';
import { deviceProfile } from '@digi/regression/runtime/device-data.ts';
import { E_SET_NOKEY, ProjectLog } from '@digi/regression/runtime/project-kit.ts';
import type { Device } from '@digi/test-support';

/**
 * The `project` service on a device without a SHARC DSP, where the machine fixture of project.device.test.ts cannot load: the service file is admitted by the firmware's port
 * (its five hook sites and the offset of the first listing record, `cf.project.value.rec_base`, resolved from the firmware's own bytes), takes its hooks, and answers a module's
 * project read at the boot. What only the firmware shows is that the sites and the listing getter resolve and the hooked code keeps running; the record reading per firmware
 * is a unit test of `ListingLayout` (`services/project/src/engine/listing_layout/tests.rs`) and the stock project menus of the full flow stay on the devices that the other file runs on.
 */
const USER = 'test/project-user';
const DEBUG = 'digikit/debug';
const CMD_READ = 0x39;
const WITHIN_MS = 30_000;
const STABLE_BLOCKS = 300;

const withoutDsp = (device: Device) => deviceProfile(device).capabilities?.dsp === 'none';

cardRigs(
  'project service without a DSP',
  {
    dsp: 'zero',
    roots: RT,
    symbols: CARD_SYMBOLS,
    initial: () => ({}),
    project: true,
    uploads: true,
    relaxFs: true,
    devices: devicesOf(withoutDsp),
  },
  (run) => {
    test('the service boots with its hooks, answers a module project read and records no project event', async () => {
      const rt = await run.load('project-boot', {
        modules: [DEBUG, USER],
        selection: [DEBUG, USER].map((id) => run.mod(id).name),
        stableBlocks: STABLE_BLOCKS,
      });
      const log = await ProjectLog.openBoot((f) => run.usb(rt, f), rt.clock, [USER]);
      await log.until('STABLE', () => true, { what: 'STABLE at the start' });
      const state = await pollUntil(
        rt.clock,
        async () => {
          const r = await run.usb(rt, (dk) => dk.request(CMD_READ)).catch(() => null);
          return r !== null && r.status === 0 ? Buffer.from(r.body) : null;
        },
        (b) => b !== null,
        { withinMs: WITHIN_MS, message: `${USER} answers its read command` },
      );
      expect(state!.readInt32BE(0), 'the module asked for a project value and the service found none').toBe(E_SET_NOKEY);
      expect(log.all('PROJECT_LOADED').concat(log.all('PROJECT_IGNORED'), log.all('PROJECT_SAVED')), 'no project event at the start').toEqual([]);
      await rt.session.expectNoFault('after the boot');
    });
  },
);
