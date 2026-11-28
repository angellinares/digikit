import { describe, expect, it, vi } from 'vitest';
import type { DkSession } from '@digi/dk-session';
import { registry } from '../src/data/device-profiles.ts';
import { runPreparedFixture, type PreparedFixtureSession } from '../src/audition/prepared-fixture.ts';
import { validateTargetScenario } from '../src/audition/target-scenario.ts';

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

function link(midi: number[][] = []): PreparedFixtureSession {
  const session = { info: async () => ({ safe_mode: false }), clock: {} } as unknown as DkSession;
  return {
    session,
    capture: { start: async () => 1, finish: async () => pcm() },
    source: { kind: 'emulator', session: 0 },
    button: async () => {},
    midi: { send: async (bytes) => void midi.push([...bytes]) },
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

  it('plays a scenario stimulus as MIDI on Track 1 instead of tapping the trigger', async () => {
    const midi: number[][] = [];
    const taps: boolean[] = [];
    const hold = registry.devices.find(({ id }) => id === device)!.midi!.params.amp_hold!.cc!;
    const scenario = validateTargetScenario({
      version: 1,
      name: 'sustained',
      module: 'acme/master',
      stimulus: { note: 90, velocity: 90, gate_ms: 9000, hold: true },
      steps: [
        { action: 'verify-effect', route: 'send' },
        { action: 'set-send', track: 1, value: 0 },
        { action: 'capture', take: 'dry' },
        { action: 'set-send', track: 1, value: 112 },
        { action: 'capture', take: 'wet' },
        { action: 'check', kind: 'peak', take: 'wet' },
      ],
    });
    expect(scenario.stimulus).toMatchObject({ capture_ms: 10500, velocity: 90, hold: true });
    const report = await runPreparedFixture({
      devices: registry,
      device,
      module: 'acme/master',
      kind: 'fx',
      samplePool: false,
      panel: { trigger: 1, sendEncoder: 2 },
      scenario: () => scenario,
      checkTakes,
      signal: new AbortController().signal,
      withSession: async (_phase, run) => {
        const session = link(midi);
        session.button = async (_code, down) => void taps.push(down);
        return run(session);
      },
    });
    expect(report.outcome).toBe('pass');
    // each take: AMP HOLD = NOTE, then the note on and off of Track 1 (channel 1)
    expect(midi.slice(0, 3)).toEqual([
      [0xb0, hold, 127],
      [0x90, 90, 90],
      [0x80, 90, 0],
    ]);
    expect(midi).toHaveLength(6);
    expect(taps).toEqual([]);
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
