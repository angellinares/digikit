import { pollUntil, word } from '@digi/test-support';
import { expect } from 'vitest';
import { type Rt } from './panel-waits.ts';
import { planSymbol, type RuntimePlan } from './runtime-plan.ts';
import { ProtocolRun } from './project-log.ts';

/** A module's live job that ends: UNLOAD of `modulePath`, then wait (emulated time) until the job counter `DKRT_BOOT + 252` moved and the job is done. The job needs the DSP, and the paused protocol's short steps do not reach its end (as in the reload round-trip test). */
export async function unloadLive(rt: Rt, usb: ProtocolRun, plan: RuntimePlan, modulePath: string): Promise<void> {
  const reloads = planSymbol(plan, 'DKRT_BOOT') + 252;
  const before = await word(rt.session, reloads);
  await usb((dk) => dk.unload(modulePath));
  const end = await pollUntil(
    rt.clock,
    async () => ({ st: await usb((dk) => dk.reloadState()), n: await word(rt.session, reloads) }),
    (v) => v.st.phase === 2 && v.n > before,
    { withinMs: 20_000, message: `the unload of ${modulePath} finished` },
  );
  expect({ result: end.st.result, unloaded: end.st.unloaded }, `the unload of ${modulePath}`).toEqual({
    result: 0,
    unloaded: true,
  });
}
