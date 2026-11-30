// The fixed-wait ratchet (docs/TESTING.md "Fixed waits"): wall-time waits, counted emulated-time settles, and what a rise or fall reports.
import { describe, expect, it } from 'vitest';
import { judge, scan, scanText } from '../fixed-waits.mjs';

const run = (text, baseline = {}) =>
  judge(
    scan(['a.device.test.ts'], () => text),
    baseline,
  );

describe('fixed waits', () => {
  it('fails a wall-time sleep with no baseline', () => {
    const r = run('await new Promise((r) => setTimeout(r, 50));\n', { 'a.device.test.ts': 99 });
    expect(r.fail).toBe(true);
    expect(r.out[0]).toMatch(/^a\.device\.test\.ts:1: wall-time wait/);
  });

  it('passes a hang guard with the allow comment on its line or the line above', () => {
    expect(run('const t = setTimeout(abort, 5000); // wall-time: hang guard\n').fail).toBe(false);
    expect(run('// wall-time: hang guard\nconst t = setTimeout(abort, 5000);\n').fail).toBe(false);
  });

  it('passes a wall-time line listed in allowWallTime for that file only', () => {
    const allow = [{ file: 'a.device.test.ts', match: 'setInterval(', why: 'x' }];
    const text = 'setInterval(tick, 5);\n';
    expect(
      judge(
        scan(['a.device.test.ts'], () => text, allow),
        {},
      ).fail,
    ).toBe(false);
    expect(
      judge(
        scan(['b.device.test.ts'], () => text, allow),
        {},
      ).fail,
    ).toBe(true);
  });

  it('fails an added settle, naming the line and the replacement', () => {
    const r = run('await waitClock(clock, 100);\nawait waitClock(clock, 200);\n', { 'a.device.test.ts': 1 });
    expect(r.fail).toBe(true);
    expect(r.out[0]).toMatch(/^a\.device\.test\.ts:2: fixed settle 1 -> 2.*view: 'changed'/);
  });

  it('fails a removed settle with the hint to lower the baseline', () => {
    const r = run('await ui.tap(k, { until: { view: "changed" } });\n', { 'a.device.test.ts': 1 });
    expect(r.fail).toBe(true);
    expect(r.out[0]).toMatch(/1 -> 0.*--write/);
  });

  it('passes when the count equals the baseline', () => {
    expect(run('await ui.wait({ ms: 300, why: "x" });\n', { 'a.device.test.ts': 1 }).fail).toBe(false);
  });

  it('does not count bounded state waits, comments, imports or the helper definition', () => {
    const text = [
      "import { waitClock } from './timing.ts';",
      'export async function waitClock(c, ms) {}',
      '// await waitClock(clock, 5)',
      "await ui.tap(k, { until: { view: 'changed' } });",
      "await ui.tap(k, { until: { event: 'x', withinMs: 2000 } });",
      'await ui.wait({ state: read, done: (v) => v, withinMs: 3000 });',
      'type Until = { ms: number; why: string };',
    ].join('\n');
    expect(scanText(text)).toEqual({ wall: [], fixed: [] });
  });

  it('counts each helper form', () => {
    const text =
      'await waitClock(c, 1);\nawait advanceLong(rt, 2);\nawait ui.settle(50);\nawait ui.wait({ ms: 3, why: "w" });\n';
    expect(scanText(text).fixed.map((f) => f.helper)).toEqual(['waitClock', 'advanceLong', 'settle', 'ms-until']);
  });
});
