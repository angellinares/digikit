import type { Device, SessionOptions } from '@digi/test-support';
import { afterEach, describe, test } from 'vitest';
import { expectRuntimeBoot } from '../runtime-boot.ts';
import type { TestRuntime } from '../test-runtime.ts';
import { timePhase, timingContext } from '../timing.ts';
import { FIRMWARE, FULL_TIER, rigPlan, type PatchSet, selectDevices, skipEmptyHalf } from './devices.ts';
import { traceSection } from '@digi/dk-session';
import { runtimeRig } from './rig/runtime-rig.ts';
import { replayAfterEach, replayPath } from './trace-replay.ts';

/**
 * The rig of a runtime test: one runtime on its own daemon, booted through the daemon's patch set (no prepared image) on the cached live card, with no write watch,
 * and served from the trace under `DIGI_REPLAY`.
 */
function sessionRig(device: Device, name: string, opts: NonNullable<Parameters<typeof runtimeTests>[2]>) {
  return runtimeRig(device, name, {
    lifecycle: 'fresh',
    image: { kind: 'daemon', patchSet: opts.patchSet },
    dsp: opts.dsp,
    mirror: opts.mirror,
    cards: { ...(opts.blankCard ? { initial: 'daemon' as const } : {}), stableBlocks: opts.stableBlocks },
    safety: { policy: 'off' },
    replay: 'serve',
  }).fresh();
}

/** One test per device, each on its own fresh runtime daemon that has passed `expectRuntimeBoot`. */
export function runtimeTests(
  name: string,
  body: (runtime: TestRuntime) => Promise<void>,
  opts: {
    patchSet?: PatchSet;
    dsp?: SessionOptions['dsp'];
    mirror?: boolean;
    /** Leave the card to the daemon (the stock initialisation of a blank card), instead of the cached card of `liveCard`. */
    blankCard?: boolean;
    /** The stable period of the card in DSP blocks (default `LIVE_STABLE_BLOCKS`; 0 is the runtime's 30 s). */
    stableBlocks?: number;
    devices?: readonly Device[];
    full?: boolean;
    skip?: string;
  } = {},
): void {
  const selected = selectDevices(opts.devices);
  skipEmptyHalf(selected, name);
  for (const device of selected) {
    describe.skipIf((opts.full === true && !FULL_TIER) || opts.skip !== undefined)(
      `${device.toUpperCase()} ${FIRMWARE[device]}`,
      () => {
        if (replayPath) afterEach(replayAfterEach);
        const handle = sessionRig(device, name, opts);
        test(name, async () => {
          if (handle.replayed) return body(handle.runtime);
          await expectRuntimeBoot(handle.runtime);
          await timePhase('scenario.body', () => body(handle.runtime), timingContext(handle.runtime.session));
        });
      },
    );
  }
}

/**
 * One fresh runtime daemon per device shared by several tests of one file, for facts that each need only the booted firmware and one setup (`setup` runs once, before the
 * first test). The tests run in order; each leaves the firmware as it found it. Use it instead of one `runtimeTests` call per fact when the facts share an install: a boot costs more
 * than a step.
 */
export function runtimeSuite(
  name: string,
  opts: Parameters<typeof runtimeTests>[2] & { setup?: (runtime: TestRuntime) => Promise<void> },
  define: (runtime: () => Promise<TestRuntime>, device: Device) => void,
): void {
  const selected = selectDevices(opts.devices);
  skipEmptyHalf(selected, name);
  for (const device of selected) {
    describe.skipIf((opts.full === true && !FULL_TIER) || opts.skip !== undefined)(
      `${device.toUpperCase()} ${FIRMWARE[device]}`,
      () => {
        if (replayPath) afterEach(replayAfterEach);
        const handle = sessionRig(device, name, opts);
        let ready: Promise<TestRuntime> | undefined;
        // `expectRuntimeBoot` (an `expect.poll`) cannot run in `beforeAll`: the first test that asks for the runtime boots it
        const runtime = () =>
          handle.replayed
            ? Promise.resolve(handle.runtime)
            : (ready ??= (async () => {
                await expectRuntimeBoot(handle.runtime);
                traceSection('setup');
                try {
                  await opts.setup?.(handle.runtime);
                } finally {
                  traceSection(undefined);
                }
                return handle.runtime;
              })());
        define(runtime, device);
      },
    );
  }
}
