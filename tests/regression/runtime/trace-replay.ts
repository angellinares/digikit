// DIGI_REPLAY=trace.ndjson (dormant test tooling, docs/TESTING.md "Semantic traces"): `runtimeTests` / `runtimeSuite` skip the emulator, boot and setup and
// give the test a runtime on the fake daemon (`ReplayDaemon`) instead: the real DkSession, RuntimeEvents, Ui and the unchanged test body.
import fs from 'node:fs';
import { DkSession, parseTrace, type Clock } from '@digi/dk-session';
import { emulatorClock, ReplayDaemon, type Device, type Session } from '@digi/test-support';
import { expect } from 'vitest';
import type { TestRuntime } from '../test-runtime.ts';
import { withWaitApi } from '../wait-api.ts';

export const replayPath = process.env.DIGI_REPLAY;

const daemons = new Set<ReplayDaemon>();

export function replayRuntime(device: Device): TestRuntime {
  const world = new ReplayDaemon(parseTrace(fs.readFileSync(replayPath!, 'utf8')), expect.getState().currentTestName!);
  daemons.add(world);
  const session = {
    options: { device },
    dsp: 'sharc',
    status: async () => world.status(),
    client: world.client,
    expectNoFault: async () => {},
    requireDsp: () => {},
  } as unknown as Session;
  const clock: Clock = emulatorClock(session);
  const dk = new DkSession(world.transport, { clock });
  return withWaitApi({ session, dk, close: async () => {} });
}

/** An `afterEach` hook: a request the trace could not answer fails the test even when the body swallowed the error, next to the test's own failure when it has one. */
export function replayAfterEach(): void {
  const found = [...daemons].map((d) => d.divergence).find((d) => d !== undefined);
  daemons.clear();
  if (found) throw found;
}
