import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PreparedFixtureOptions, PreparedFixtureReport } from '../src/audition/prepared-fixture.ts';
import { runHostFixture } from '../src/audition/host-fixture.ts';
import { registry } from '../src/data/device-profiles.ts';
import type { TargetFixtureHost } from '../src/host/target-fixture.ts';

// The workload runs the real session over a fake port; only the firmware-driving run is scripted.
let script: (options: PreparedFixtureOptions) => Promise<PreparedFixtureReport>;
vi.mock('../src/audition/prepared-fixture.ts', () => ({
  runPreparedFixture: (options: PreparedFixtureOptions) => script(options),
}));

const device = registry.devices.find(({ acceptance }) => acceptance)!.id;
const panel = { keys: [{ code: 1, legend: '1', style: 'trig' }], knobs: [{ label: 'A', encoder: 3 }] };
const pcm = (frames: number) => new Float32Array(frames * 2).fill(0.25).buffer;

function report(patch: Partial<PreparedFixtureReport> = {}): PreparedFixtureReport {
  return {
    schema: 'dk.target-test/1',
    module: 'acme/fx',
    name: 'Prepared emulator fixture',
    outcome: 'pass',
    fixture: 'prepared-emulator',
    target: { device, os: '1' },
    steps: [],
    ...patch,
  };
}

function fakePort(
  open: TargetFixtureHost['open'] = async () => {},
  publishScreen: TargetFixtureHost['publishScreen'] = async () => '/out/r1/failure.oled',
) {
  const calls: string[] = [];
  const published: { name: string; bytes: number }[] = [];
  let json = '';
  const port: TargetFixtureHost = {
    prepare: async () => ({ run: 'r1', folder: '/out/r1', kind: 'machine', os: '1', samplePool: false }),
    open: async (run, phase) => {
      calls.push('open:' + phase);
      await open(run, phase);
    },
    rpc: async () => ({}) as never,
    captureStart: async () => 7,
    captureFinish: async (_run, _id, cancel) => (cancel ? new ArrayBuffer(0) : pcm(10)),
    reserveRun: async () => ({ run: 'r1', folder: '/out/r1' }),
    publishTake: async (_run, name, data) => void published.push({ name, bytes: data.byteLength }),
    publishReport: async (_run, text) => ((json = text), '/out/r1/target-test.json'),
    publishScreen: async (runId) => (calls.push('screen'), publishScreen(runId)),
    close: async () => void calls.push('close'),
    release: async () => (calls.push('release'), { folder: '/out/r1' }),
    checkTakes: async (checks) => checks.map(() => ({ pass: true, evidence: {} })),
  };
  return { port, calls, published, json: () => json };
}

const run = (port: TargetFixtureHost, signal?: AbortSignal) =>
  runHostFixture({
    port,
    devices: registry,
    panel: () => panel,
    module: 'acme/fx',
    device,
    signal,
    sampleWasm: async () => new ArrayBuffer(0),
  });

afterEach(() => vi.useRealTimers());

describe('runHostFixture', () => {
  it('publishes both takes and the report, then closes and releases', async () => {
    const { port, calls, published, json } = fakePort();
    script = async ({ withSession }) => {
      const take = await withSession('selected', async ({ capture, source }) => {
        const id = await capture.start(source);
        return { pcm: await capture.finish(id, false), sampleRate: 48_000 as const };
      });
      return report({ takes: { dry: take, wet: take } });
    };
    const outcome = await run(port);
    expect(outcome).toEqual({ folder: '/out/r1', outcome: 'pass', detail: null });
    expect(published).toEqual([
      { name: 'dry', bytes: 80 },
      { name: 'wet', bytes: 80 },
    ]);
    expect(JSON.parse(json()).takes.dry).toMatchObject({ file: 'dry.wav', frames: 10, sampleRate: 48_000 });
    expect(JSON.stringify(JSON.parse(json()))).not.toContain('pcm');
    expect(calls).toEqual(['open:selected', 'close', 'close', 'release']);
  });

  it('keeps a partial take when the run fails and still closes and releases', async () => {
    const { port, calls, published } = fakePort();
    script = async ({ withSession }) => {
      const dry = { pcm: pcm(4), sampleRate: 48_000 as const };
      const error = await withSession('selected', async () => {
        throw new Error('wet capture failed');
      }).then(
        () => '',
        (cause: Error) => cause.message,
      );
      return report({ outcome: 'fail', error, takes: { dry } });
    };
    const outcome = await run(port);
    expect(outcome).toEqual({ folder: '/out/r1', outcome: 'fail', detail: 'wet capture failed' });
    expect(published).toEqual([{ name: 'dry', bytes: 32 }]);
    expect(calls.at(-1)).toBe('release');
    expect(calls).toContain('close');
  });

  it('grabs the screen on a phase failure, and a failed grab does not mask the failure', async () => {
    const { port, calls } = fakePort(undefined, async () => {
      throw new Error('no frame');
    });
    script = async (options) => {
      await options.onFailure!({} as never, 'selected');
      return report({ outcome: 'fail', error: 'send test failed' });
    };
    const outcome = await run(port);
    expect(outcome).toEqual({ folder: '/out/r1', outcome: 'fail', detail: 'send test failed' });
    expect(calls).toContain('screen');
  });

  it('cancels while the emulator boots and still closes and releases', async () => {
    const { port, calls } = fakePort(() => new Promise<void>(() => {}));
    const abort = new AbortController();
    script = async ({ withSession }) => {
      const error = await withSession('selected', async () => {}).then(
        () => '',
        (cause: Error) => cause.message,
      );
      return report({ outcome: 'fail', error });
    };
    const pending = run(port, abort.signal);
    await vi.waitFor(() => expect(calls).toContain('open:selected'));
    abort.abort();
    const outcome = await pending;
    expect(outcome.outcome).toBe('fail');
    expect(outcome.detail).toMatch(/cancelled/);
    expect(calls).toContain('close');
    expect(calls.at(-1)).toBe('release');
  });

  it('reports a failed publish instead of passing', async () => {
    const { port, calls } = fakePort();
    port.publishReport = async () => {
      throw new Error('schema rejected');
    };
    script = async () => report();
    const outcome = await run(port);
    expect(outcome.outcome).toBe('fail');
    expect(outcome.detail).toContain('schema rejected');
    expect(calls.at(-1)).toBe('release');
  });

  it('states the first failed step when the report names no error', async () => {
    const { port } = fakePort();
    script = async () =>
      report({
        outcome: 'fail',
        steps: [
          { index: 1, step: { action: 'a' }, outcome: 'pass' },
          { index: 2, step: { action: 'b' }, outcome: 'fail', error: 'send did not move' },
        ],
      });
    expect((await run(port)).detail).toBe('send did not move');
  });
});
