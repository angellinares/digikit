import { describe, expect, it, vi } from 'vitest';
import type { DkSession } from '@digi/dk-session';
import { registry } from '../src/data/device-profiles.ts';
import { runPreparedFixture, type PreparedFixtureSession } from '../src/audition/prepared-fixture.ts';

vi.mock('@digi/dk-session', async (original) => ({
  ...(await original<object>()),
  RuntimeEvents: class {
    async listen() {}
  },
  waitClock: async () => {},
}));
vi.mock('../src/calibration/rigsetup.ts', () => ({ sessionSetup: () => async () => {} }));
vi.mock('../src/calibration/effects.ts', () => ({ sessionEffects: () => async () => ({ route: 'master' }) }));

const device = registry.devices.find(({ acceptance }) => acceptance)!.id;
const checkTakes = async (checks: readonly object[]) => checks.map(() => ({ pass: true, evidence: {} }));
const pcm = () => new Float32Array(48_000 * 2).fill(0.25).buffer;

function link(): PreparedFixtureSession {
  const session = { info: async () => ({ safe_mode: false }), clock: {} } as unknown as DkSession;
  return {
    session,
    capture: { start: async () => 1, finish: async () => pcm() },
    source: { kind: 'emulator', session: 0 },
    button: async () => {},
  };
}

describe('runPreparedFixture', () => {
  it('records a master effect and takes its baseline in a second phase', async () => {
    const phases: string[] = [];
    const report = await runPreparedFixture({
      devices: registry,
      device,
      module: 'acme/master',
      kind: 'fx',
      samplePool: false,
      panel: { trigger: 1, sendEncoder: 2 },
      checkTakes,
      signal: new AbortController().signal,
      withSession: async (phase, run) => (phases.push(phase), run(link())),
    });
    expect(phases).toEqual(['selected', 'baseline']);
    expect(Object.keys(report.takes ?? {}).sort()).toEqual(['dry', 'wet']);
  });

  it('keeps the first take and calls the failure hook inside the phase when a capture fails', async () => {
    let captures = 0;
    let open = false;
    const hook = vi.fn(async () => void (open ? undefined : expect.fail('hook ran after the phase closed')));
    const report = await runPreparedFixture({
      devices: registry,
      device,
      module: 'acme/machine',
      kind: 'machine',
      samplePool: false,
      panel: { trigger: 1, sendEncoder: 2 },
      checkTakes,
      signal: new AbortController().signal,
      onFailure: hook,
      withSession: async (_phase, run) => {
        open = true;
        const session = link();
        session.capture.finish = async () => {
          if (++captures === 2) throw new Error('capture lost');
          return pcm();
        };
        try {
          return await run(session);
        } finally {
          open = false;
        }
      },
    });
    expect(report.outcome).toBe('fail');
    expect(report.error).toContain('capture lost');
    expect(report.takes?.dry).toBeDefined();
    expect(hook).toHaveBeenCalledOnce();
  });
});
