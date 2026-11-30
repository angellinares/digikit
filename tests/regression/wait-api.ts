import { RuntimeEvents, traceBind, type WaitRecord } from '@digi/dk-session';
import { expect } from 'vitest';
import {
  emulatorClock,
  emulatorRead,
  panelInput,
  readViewStack,
  viewStackFacts,
  type Device,
} from '@digi/test-support';
import { Ui } from './runtime/ui.ts';
import type { PatchedSession, TestRuntime } from './test-runtime.ts';
import { recordPhase } from './timing.ts';

/** A wait turned into a timing record. */
const recordWait = (r: WaitRecord): void => {
  recordPhase(`wait.${r.kind}`, r.wallMs, { what: r.what, clockMs: r.clockMs, ok: r.ok });
};

/** A patched session with the clock, `listen` and `ui` added (also for one built by hand). */
export function withWaitApi(ps: PatchedSession): TestRuntime {
  const { session, dk } = ps;
  const clock = emulatorClock(session);
  let current: RuntimeEvents | undefined;
  // Built on first use: a host test of a helper (a fake session) never reads the view stack, and the device data it needs exists only for a device.
  let facts: ReturnType<typeof viewStackFacts> | undefined;
  const views = async () => {
    facts ??= viewStackFacts(session.options.device as Device);
    if (!facts) throw new Error(`no view stack facts for ${session.options.device}`);
    return readViewStack(emulatorRead(session), facts);
  };
  traceBind({
    now: () => clock.now(),
    test: () => expect.getState().currentTestName,
    file: () => expect.getState().testPath,
  });
  return {
    ...ps,
    clock,
    async listen(opts) {
      const events = new RuntimeEvents(dk, clock, { onWait: recordWait });
      await events.listen(opts);
      current = events;
      return events;
    },
    ui: new Ui(panelInput(session, clock), clock, () => current, recordWait, session, views),
  };
}
