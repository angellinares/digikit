import { expect, test } from 'vitest';
import { createModuleClient, type ModuleFileClient, type ServiceClient } from '@digi/module-ui';
import { createDeviceModuleChannel } from '../../../packages/workbench-core/src/module-ui/device-module-channel.ts';
import { deviceQueryChannel } from '../../../packages/workbench-core/src/module-ui/device-queries.ts';
import { deviceSettingsChannel } from '../../../packages/workbench-core/src/module-ui/device-settings.ts';
import { ProjectUser } from '../../../tests/fixtures/modules/project-user/workbench/gen/project_user_pb.js';
import { pollUntil } from '@digi/test-support';
import { CARD_SYMBOLS } from '@digi/regression/runtime/card-symbols.ts';
import { cardRigs } from '@digi/regression/runtime/card-rig.ts';
import { patchkit } from '@digi/regression/runtime/patchkit.ts';
import { RT } from '@digi/regression/runtime/runtime-roots.ts';
import { devicesOf } from '@digi/regression/runtime/devices.ts';
import { deviceProfile } from '@digi/regression/runtime/device-data.ts';
import {
  dkpOf,
  E_SET_NOKEY,
  ProjectLog,
  projectPaths,
  readStoreFile,
  savePanelProject,
  slotFile,
} from '@digi/regression/runtime/project-kit.ts';
import type { Device } from '@digi/test-support';

/**
 * The `project` service on a device without a SHARC DSP, where the machine fixture of project.device.test.ts cannot load: the service file is admitted by the firmware's port
 * (its five hook sites and the offset of the first listing record, `cf.project.value.rec_base`, resolved from the firmware's own bytes), takes its hooks, and answers a module's
 * project read at the boot, and lists a project saved through the stock panel. What only the firmware shows is that the sites and the listing getter resolve and the hooked code keeps running; the record reading per firmware
 * is a unit test of `ListingLayout` (`services/project/src/engine/listing_layout/tests.rs`) and the stock project menus of the full flow stay on the devices that the other file runs on.
 */
const USER = 'test/project-user';
const DEBUG = 'digikit/debug';
const CMD_READ = 0x39;
const WITHIN_MS = 30_000;
const STABLE_BLOCKS = 300;
/** The slot of the save: the first project, the list shows it as 001. A slot nothing was saved to must list as empty. */
const SLOT_SAVED = 0;
const SLOT_EMPTY = 1;

type ProjectUserClient = ServiceClient<typeof ProjectUser>;
const unused = async (): Promise<never> => {
  throw new Error('this test uses no module files');
};
const noFiles: ModuleFileClient = { list: unused, read: unused, send: unused, remove: unused };

const withoutDsp = (device: Device) => deviceProfile(device).capabilities?.dsp === 'none';

cardRigs(
  'project service without a DSP',
  {
    dsp: 'zero',
    roots: RT,
    // a device without a SHARC has no prebuilt images: the rig builds the emulator patch set image at test time (the service files come from the card)
    patchExec: patchkit,
    symbols: CARD_SYMBOLS,
    initial: () => ({}),
    project: true,
    uploads: true,
    relaxFs: true,
    devices: devicesOf(withoutDsp),
  },
  (run) => {
    test('the service boots with its hooks, answers a module project read, and lists a project saved through the stock panel', async () => {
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

      // The listing layout the firmware shows: a project saved through the stock panel is listed by the service's List query (dk_project_list) with the name of its file and the
      // header of its slot. The records are read at `cf.project.value.rec_base`: a wrong base lists no slot 001 or another name.
      const saved = await savePanelProject(rt, { events: log, from: SLOT_SAVED });
      expect(saved!.args[0], 'PROJECT_SAVED is of the first slot').toBe(SLOT_SAVED);
      const paths = (await projectPaths((f) => run.usb(rt, f))).filter((p) => p.endsWith('.dkp'));
      const file = slotFile(paths, SLOT_SAVED);
      expect(file, `projects/001-<name>.dkp is in ${JSON.stringify(paths)}`).toBeDefined();
      const header = dkpOf(await run.usb(rt, (dk) => readStoreFile(dk, file!)));
      expect(header.name, 'the file has a name').not.toBe('');
      expect(file, 'the file name carries the header name').toBe(`projects/001-${header.name}.dkp`);
      const ask = <T>(call: (service: ProjectUserClient) => Promise<T>): Promise<T> =>
        run.usb(rt, async (dk) => {
          const mod = (await dk.modules()).find((m) => m.name === USER);
          const channel = createDeviceModuleChannel({
            settings: deviceSettingsChannel(USER),
            queries: deviceQueryChannel(async () => dk.moduleQueries(mod!.index, mod!.uiInstance!, () => true)),
            files: noFiles,
          });
          return call(createModuleClient(channel).service(ProjectUser));
        });
      const listed = await pollUntil(
        rt.clock,
        async () => {
          const r = await ask((q) => q.list({ firstSlot: 0 }));
          return r.ok ? r.value : null;
        },
        (l) => l !== null && l.items.find((i) => i.slot === SLOT_SAVED)?.dataUnknown === false,
        { withinMs: WITHIN_MS, message: 'the list knows the file of the first slot' },
      );
      const entry = listed!.items.find((i) => i.slot === SLOT_SAVED)!;
      expect(entry.hasData, 'the saved slot exists in the listing').toBe(true);
      expect(entry.name, 'the listed name is the name in the header of the slot').toBe(header.name.slice(0, 16));
      expect(listed!.items.find((i) => i.slot === SLOT_EMPTY)?.hasData ?? false, 'a slot nothing was saved to lists as empty').toBe(false);
      await rt.session.expectNoFault('after the save');
    });
  },
);
