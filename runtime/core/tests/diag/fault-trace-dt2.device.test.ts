import { button } from '@digi/test-support';
import { decodeFault, readSettingsRecord, settingsValue } from '@digi/dk-session';
import { LOG_KIND } from '@digi/dk-session/gen_proto';
import { expect } from 'vitest';
import type { TestRuntime } from '@digi/regression/test-runtime.ts';
import { liveArtifacts } from '@digi/regression/runtime/artifacts.ts';
import { installWithDebug } from '@digi/regression/runtime/debug-install.ts';
import { expectRuntimeReady } from '@digi/regression/runtime/ready.ts';
import { runtimeTests } from '@digi/regression/runtime/runtime-tests.ts';
import { prepareRuntimePlan } from '@digi/regression/runtime/runtime-plan.ts';
import { pollEmulated, withEmulatedProbe } from '@digi/regression/runtime/waits.ts';
import { waitForSafeMode, waitForSafeUi } from './fault-trace-support.ts';

/** The fault test that only the Digitakt II runs: the voice site of the DSP guard (the machine module of the test is a Digitakt II port). The CPU crash record is in `crash-capture.device.test.ts`. */
const SITE_VOICE = 1;
const STAGE_CALL = 4;

/** A machine whose render never returns: the DT2 voice site. The machine is put on track 1 through the SRC list (the first run-time machine is the 8th row). */
async function expectVoiceHang(runtime: TestRuntime): Promise<void> {
  const { session, dk } = runtime;
  await expectRuntimeReady(session);
  const plan = await prepareRuntimePlan(session, liveArtifacts(session, 'fault-trace'), ['DKRT_BOOT']);
  await installWithDebug(runtime, 'test/dyn-dsp-hang');
  const { ui } = runtime;
  // input order is the firmware's: each key ends when the firmware took it
  await ui.tap('SRC', { held: 'FUNC', until: { drained: true } });
  for (let i = 0; i < 12; i++) await ui.tap('UP', { until: { drained: true } });
  for (let i = 0; i < 7; i++) await ui.tap('DOWN', { until: { drained: true } });
  await ui.tap('YES', { until: { drained: true } });
  await ui.tap('YES', { until: { drained: true } });
  await pollEmulated(
    session,
    async () =>
      (await withEmulatedProbe(session, (q) => dk.readLog(q))).some(
        (e) =>
          e.kind === LOG_KIND.MACHINE_CHANGE && e.args[0] === 0 && (e.args[2] ?? 0) >= 7 && e.args[2] !== 0xffffffff,
      ),
    Boolean,
    { emulatedMs: 180_000, intervalMs: 2000, message: 'the run-time machine is on track 1' },
  );
  await session.client.inputButton(button('TRIG 1'), true); // the render hangs on the third block of the note
  await waitForSafeMode(runtime);
  await waitForSafeUi(runtime, plan);

  const fault = decodeFault(settingsValue(await readSettingsRecord(dk), 'dk/fault') ?? new Uint8Array());
  expect(fault).toMatchObject({ kind: 'dsp', site: SITE_VOICE, stage: STAGE_CALL, step: 0, module: 'dyn-dsp-hang' });
  expect(fault!.id, 'a run-time machine type').toBeGreaterThanOrEqual(7);
  await session.expectNoFault('voice hang');
}

runtimeTests('a machine that stops the DSP gives safe mode and names the module and the voice site', expectVoiceHang, { dsp: 'sharc',
  devices: ['dt2'],
});
