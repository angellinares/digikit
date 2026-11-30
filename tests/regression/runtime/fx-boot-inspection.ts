import { expect } from 'vitest';
import { word } from '@digi/test-support';
import { type PatchedSession } from '../test-runtime.ts';
import { record } from './artifacts.ts';
import { dropsService } from './fx-service-drop.ts';
import { bounded } from './guest-access.ts';
import { drainInputs } from './input-drain.ts';
import { moduleArtifact } from './module-artifact.ts';
import { expectRuntimeUi } from './ready.ts';
import { moduleResultsNote } from './runtime-menu.ts';
import { planSymbol, type RuntimePlan, validateRuntimePlan } from './runtime-plan.ts';
import { neededServices } from './service-files.ts';
import { bindServiceSymbols } from './service-symbols.ts';
import { pollEmulated } from './waits.ts';

/** Shared ready/boot observations; scenario assertions retain their own capacity and routing expectations. */
export async function inspectFxBoot(
  runtime: PatchedSession,
  plan: RuntimePlan,
  expectedNames: string[],
  artifacts: string,
  tag: string,
  expectedResults = expectedNames.map(() => 0),
  readiness: { afterEpoch?: number; noServices?: boolean | string[] } = {},
) {
  const { session, dk } = runtime;
  validateRuntimePlan(plan, session);
  await bounded(() => session.client.call('pcm.tap', { action: 'start' }));
  await bounded(() => session.client.call('run.mode', { mode: 'free' }));
  await expectRuntimeUi(session, plan, artifacts, readiness);
  const boot = planSymbol(plan, 'DKRT_BOOT');
  let modules = await bounded(() => dk.modules());
  let results: number[] = [];
  try {
    await pollEmulated(
      session,
      async () => {
        modules = await bounded(() => dk.modules());
        results = await Promise.all(expectedResults.map(async (_, i) => (await word(session, boot + 40 + i * 4)) | 0));
        return { names: modules.map((module) => module.name), results };
      },
      (state) => JSON.stringify(state) === JSON.stringify({ names: expectedNames, results: expectedResults }),
      { emulatedMs: 30_000, intervalMs: 500, message: 'the expected modules and results' },
    );
  } catch (error) {
    throw new Error(`${(error as Error).message}${await moduleResultsNote(session, plan, results)}`);
  }
  const capacity = await bounded(() => dk.capacity());
  await drainInputs(session);
  await bounded(() => session.client.call('run.mode', { mode: 'paused' }));
  const fields = await Promise.all(Array.from({ length: 10 }, (_, i) => word(session, boot + i * 4)));
  // the symbols of the fx service file for this boot (`symbolsOf`): the runtime loads the file only when a selected module needs it, so a boot of machines
  // alone (or a preset with `noServices`) has none; any other boot without them fails here
  const needsFx = neededServices(expectedNames.map((id) => moduleArtifact(session.options.device, id))).some(
    (s) => s.service === 'fx',
  );
  await bindServiceSymbols(runtime, plan, 'fx', { expected: !dropsService(readiness.noServices, 'fx') && needsFx });
  expect(fields.slice(0, 4)).toEqual([0x444b4254, 1, 0, 0]);
  expect(fields.slice(7, 10)).toEqual([expectedResults.length, expectedNames.length, 1]);
  const status = await bounded(() => session.status());
  expect(status.mode).toBe('paused');
  expect(status.cf.input_pending).toBe(0);
  expect(status.scheduled_inputs).toBe(0);
  record(artifacts, tag, { fields, modules, results, capacity, status, load: session.loadResult });
  return { fields, modules, results, capacity, epoch: status.epoch };
}
