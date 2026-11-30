import { expect, test } from 'vitest';
import { bars, pointAt, traces, waveform } from '../src/shell/about-board';

const W = 1000;
const H = 700;
const chip = { x: W / 2, y: H * 0.42, scale: (0.38 * H) / 512 };
const map = (v: number, o: number) => o + (v - 256) * chip.scale;
const ends = [200, 256, 312];
const pins = [
  ...ends.map((y) => ({ x: map(73, chip.x), y: map(y, chip.y) })),
  ...ends.map((y) => ({ x: map(439, chip.x), y: map(y, chip.y) })),
  ...ends.map((x) => ({ x: map(x, chip.x), y: map(73, chip.y) })),
  ...ends.map((x) => ({ x: map(x, chip.x), y: map(439, chip.y) })),
];

test('twelve traces, each starting at its pin', () => {
  const list = traces(W, H, chip);
  expect(list).toHaveLength(12);
  list.forEach((trace, i) => {
    expect(trace.points[0]!.x).toBeCloseTo(pins[i]!.x, 6);
    expect(trace.points[0]!.y).toBeCloseTo(pins[i]!.y, 6);
  });
});

test('segments are horizontal, vertical or 45 degrees and stay inside the margin', () => {
  for (const trace of traces(W, H, chip)) {
    for (let i = 1; i < trace.points.length; i++) {
      const dx = Math.abs(trace.points[i]!.x - trace.points[i - 1]!.x);
      const dy = Math.abs(trace.points[i]!.y - trace.points[i - 1]!.y);
      expect(dx < 1e-6 || dy < 1e-6 || Math.abs(dx - dy) < 1e-6).toBe(true);
    }
    for (const p of trace.points.slice(1)) {
      expect(p.x).toBeGreaterThanOrEqual(16 - 1e-6);
      expect(p.x).toBeLessThanOrEqual(W - 16 + 1e-6);
      expect(p.y).toBeGreaterThanOrEqual(16 - 1e-6);
      expect(p.y).toBeLessThanOrEqual(H - 16 + 1e-6);
    }
  }
});

test('pointAt runs from the start to the end and clamps', () => {
  for (const trace of traces(W, H, chip)) {
    const last = trace.points[trace.points.length - 1]!;
    expect(pointAt(trace, 0)).toEqual(trace.points[0]);
    const end = pointAt(trace, trace.length);
    expect(end.x).toBeCloseTo(last.x, 6);
    expect(end.y).toBeCloseTo(last.y, 6);
    expect(pointAt(trace, trace.length + 50)).toEqual(pointAt(trace, trace.length + 100));
  }
});

test('bars stay within 6..44 and move smoothly', () => {
  for (let t = 0; t < 120; t += 0.37) {
    const now = bars(t);
    const next = bars(t + 0.016);
    expect(now).toHaveLength(7);
    now.forEach((h, i) => {
      expect(h).toBeGreaterThanOrEqual(6);
      expect(h).toBeLessThanOrEqual(44);
      expect(Math.abs(next[i]! - h)).toBeLessThan(1);
    });
  }
});

test('the waveform stays within 18 and moves smoothly', () => {
  for (let t = 0; t < 120; t += 0.37) {
    const now = waveform(t, 32);
    const next = waveform(t + 0.016, 32);
    expect(now).toHaveLength(32);
    now.forEach((y, i) => {
      expect(Math.abs(y)).toBeLessThanOrEqual(18);
      expect(Math.abs(next[i]! - y)).toBeLessThan(1);
    });
  }
});
