import { describe, expect, it, vi } from 'vitest';
import type { TakeCheckResult } from '../src/host/target-fixture.ts';
import type { EffectTake } from '../src/audition/capture.ts';
import { parseTargetScenario } from '../src/audition/target-scenario.ts';
import { runTargetTest, type TargetTestStepResult } from '../src/audition/target-test.ts';

const scenarioText = `
version = 1
name = "Delay send"
module = "digikit/delay"
[[steps]]
action = "verify-effect"
route = "send"
[[steps]]
action = "set-send"
track = 1
value = 0
[[steps]]
action = "capture"
take = "dry"
[[steps]]
action = "set-send"
track = 1
value = 96
[[steps]]
action = "capture"
take = "wet"
[[steps]]
action = "check"
take = "wet"
kind = "peak"
max = 0.9
[[steps]]
action = "check"
take = "wet"
kind = "band-change"
other = "dry"
min_time_variation_db = 1.0
`;

function take({ offset = 0, polarity = 1, echo = false, level = 0.4 } = {}): EffectTake {
  const pcm = new ArrayBuffer(24_000 * 8);
  const stereo = new DataView(pcm);
  for (let i = 0; i < 1800; i++) {
    const signal = polarity * level * Math.sin(i / 11) * (1 - i / 1800);
    const where = 2400 + offset + i;
    stereo.setFloat32(where * 8, signal, true);
    stereo.setFloat32(where * 8 + 4, signal * 0.8, true);
    if (echo) {
      stereo.setFloat32((where + 7200) * 8, signal * 0.4, true);
      stereo.setFloat32((where + 7200) * 8 + 4, signal * 0.5, true);
    }
  }
  return {
    pcm,
    sampleRate: 48_000,
    source: { kind: 'usb', input: 'Digitakt USB Audio' },
    module: 'digikit/delay',
    port: 'target',
    fw_id: 'firmware',
    image_id: 'image',
    route: 'send',
    row: 8,
  };
}

function fakeOperations(dry = take(), wet = take({ offset: 1555, echo: true })) {
  return {
    verifyEffect: vi.fn(async () => ({ module: dry.module, route: dry.route, row: dry.row })),
    setSend: vi.fn(async (_track: number, value: number) => ({ observed: value })),
    capture: vi.fn<() => Promise<EffectTake>>().mockResolvedValueOnce(dry).mockResolvedValueOnce(wet),
    // The native checks are `dsp-quality`'s (tested there): the stand-in answers each check from its spec.
    checkTakes: vi.fn(async (checks: readonly { kind: string }[], _takes: object): Promise<TakeCheckResult[]> =>
      checks.map(({ kind }) => ({
        pass: kind !== 'band-change',
        evidence: { kind, peak: 0.4 },
        error: kind === 'band-change' ? 'time variation 0.1 dB is below 1 dB' : null,
      })),
    ),
  };
}

describe('target-test scenarios', () => {
  it.each([
    ['version', scenarioText.replace('version = 1', 'version = 2')],
    ['author/name', scenarioText.replace('digikit/delay', '../delay')],
    ['unknown field', scenarioText.replace('version = 1', 'version = 1\nextra = true')],
    ['unknown field', scenarioText.replace('route = "send"', 'route = "send"\nextra = true')],
    ['supported action', scenarioText.replace('"capture"', '"shell"')],
    ['track must be 1', scenarioText.replace('track = 1', 'track = 2')],
    ['integer between 0 and 127', scenarioText.replace('value = 96', 'value = 128')],
    ['integer between 0 and 127', scenarioText.replace('value = 96', 'value = 96.5')],
    ['dry" or "wet', scenarioText.replace('other = "dry"', 'other = "mid"')],
    ['needs the rig', scenarioText.replace('kind = "peak"', 'kind = "instructions"')],
    ['finite number', scenarioText.replace('max = 0.9', 'max = nan')],
    ['five', scenarioText.split('[[steps]]\naction = "check"')[0]],
    ['capture dry', scenarioText.replace('take = "dry"', 'take = "wet"')],
    ['set a positive send', scenarioText.replace('value = 96', 'value = 0')],
  ])('rejects invalid %s', (message, text) => {
    expect(() => parseTargetScenario(text)).toThrow(message);
  });

  it('validates the complete input again before asking the target to do anything', async () => {
    const ops = fakeOperations();
    const invalid = { ...parseTargetScenario(scenarioText), name: '' };
    await expect(runTargetTest(invalid, ops)).rejects.toThrow('needs a name');
    expect(ops.verifyEffect).not.toHaveBeenCalled();
    expect(ops.setSend).not.toHaveBeenCalled();
  });
});

describe('target-test runs', () => {
  const scenario = parseTargetScenario(scenarioText);

  it('verifies the effect, checks observed sends, captures two takes, and reports audio evidence', async () => {
    const dry = take();
    const wet = take({ offset: 1555, echo: true });
    const ops = fakeOperations(dry, wet);
    const progress: TargetTestStepResult[] = [];
    const result = await runTargetTest(scenario, ops, { onStep: (step) => progress.push(step) });
    expect(result).toMatchObject({
      schema: 'dk.target-test/1',
      module: 'digikit/delay',
      name: 'Delay send',
      outcome: 'fail',
      takes: { dry, wet },
    });
    expect(progress).toEqual(result.steps);
    expect(ops.verifyEffect).toHaveBeenCalledWith(scenario.module);
    expect(ops.setSend.mock.calls).toEqual([
      [1, 0],
      [1, 96],
    ]);
    expect(ops.capture).toHaveBeenCalledTimes(2);
    expect(ops.verifyEffect).toHaveBeenCalledBefore(ops.setSend);
    expect(ops.setSend.mock.invocationCallOrder[0]).toBeLessThan(ops.capture.mock.invocationCallOrder[0]);
    expect(ops.capture.mock.invocationCallOrder[0]).toBeLessThan(ops.setSend.mock.invocationCallOrder[1]);
    expect(ops.setSend.mock.invocationCallOrder[1]).toBeLessThan(ops.capture.mock.invocationCallOrder[1]);
    expect(result.steps[2].evidence).not.toHaveProperty('pcm');
  });

  it('hands each check its spec and both takes, records its evidence and runs the checks after a failed one', async () => {
    const ops = fakeOperations();
    const result = await runTargetTest(scenario, ops);
    expect(ops.checkTakes.mock.calls.map(([checks]) => checks[0])).toEqual([
      { kind: 'peak', take: 'wet', max: 0.9 },
      { kind: 'band-change', take: 'wet', other: 'dry', min_time_variation_db: 1 },
    ]);
    expect(Object.keys(ops.checkTakes.mock.calls[0]![1])).toEqual(['dry', 'wet']);
    expect(result.steps.slice(5)).toMatchObject([
      { outcome: 'pass', evidence: { kind: 'peak', peak: 0.4 } },
      { outcome: 'fail', error: 'time variation 0.1 dB is below 1 dB', evidence: { kind: 'band-change' } },
    ]);
    expect(result.outcome).toBe('fail');
  });

  it('stops on an unexpected send read-back and keeps the completed capture', async () => {
    const dry = take();
    const ops = fakeOperations(dry);
    ops.setSend.mockResolvedValueOnce({ observed: 0 }).mockResolvedValueOnce({ observed: 7 });
    const result = await runTargetTest(scenario, ops);
    expect(result).toMatchObject({ outcome: 'fail', takes: { dry } });
    expect(result.takes?.wet).toBeUndefined();
    expect(result.steps.at(-1)).toMatchObject({ index: 4, outcome: 'fail', evidence: { observed: 7 } });
    expect(ops.capture).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['route', { row: 9 }],
    ['firmware', { fw_id: 'changed' }],
    ['audio source', { source: { kind: 'usb', input: 'Other USB Input' } }],
  ] as const)('fails if the %s changes between takes', async (_label, change) => {
    const result = await runTargetTest(scenario, fakeOperations(take(), { ...take({ echo: true }), ...change }));
    expect(result.outcome).toBe('fail');
    expect(result.steps.at(-1)).toMatchObject({ index: 5, error: expect.stringContaining('changed') });
    expect(result.takes?.wet).toBeUndefined();
  });

  it('checks cancellation between operations and reports the interrupted step', async () => {
    const controller = new AbortController();
    const ops = fakeOperations();
    const result = await runTargetTest(scenario, ops, {
      signal: controller.signal,
      onStep: ({ index }) => {
        if (index === 2) controller.abort(new Error('Target left'));
      },
    });
    expect(result.outcome).toBe('fail');
    expect(result.steps.at(-1)).toMatchObject({ index: 3, error: 'Target left' });
    expect(ops.capture).not.toHaveBeenCalled();
  });
});
