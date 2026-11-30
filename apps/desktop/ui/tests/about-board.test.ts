import { expect, test } from 'vitest';
import { bars, board, pointAt, waveform, type Board, type Point, type Rect } from '../src/shell/about-board';

const chipFor = (w: number, h: number) => ({ x: w / 2, y: h * 0.42, scale: (0.38 * Math.min(w, h)) / 512 });
const keepOutFor = (w: number, h: number): Rect[] => {
  const chip = chipFor(w, h);
  const bottom = chip.y + 256 * chip.scale;
  return [{ x: w / 2 - 180, y: bottom + 8, w: 360, h: 102 }];
};
const make = (w: number, h: number, seed = 7): Board => board(w, h, chipFor(w, h), { seed, keepOut: keepOutFor(w, h) });
const center = (r: Rect): Point => ({ x: r.x + r.w / 2, y: r.y + r.h / 2 });
const inside = (p: Point, r: Rect) => p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h;
const near = (a: Point, b: Point) => Math.abs(a.x - b.x) < 1e-6 && Math.abs(a.y - b.y) < 1e-6;

const W = 1600;
const H = 900;
const sample = make(W, H);

const cellOf = (b: Board, p: Point) =>
  `${Math.floor((p.x - b.origin.x) / b.pitch)},${Math.floor((p.y - b.origin.y) / b.pitch)}`;

/** Every grid cell a trace passes through, in order. */
function cells(b: Board, points: Point[]): string[] {
  const out: string[] = [cellOf(b, points[0]!)];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!;
    const c = points[i]!;
    const steps = Math.round(Math.max(Math.abs(c.x - a.x), Math.abs(c.y - a.y)) / b.pitch);
    for (let s = 1; s <= steps; s++) {
      out.push(cellOf(b, { x: a.x + ((c.x - a.x) * s) / steps, y: a.y + ((c.y - a.y) * s) / steps }));
    }
  }
  return out;
}

test('the same seed gives the same board, another seed a different one', () => {
  expect(make(W, H)).toEqual(sample);
  expect(make(W, H, 8).traces.length === sample.traces.length && make(W, H, 8).vias.length === sample.vias.length).toBe(
    false,
  );
});

test('every segment is horizontal, vertical or 45 degrees', () => {
  for (const trace of sample.traces) {
    expect(trace.points.length).toBeGreaterThanOrEqual(2);
    for (let i = 1; i < trace.points.length; i++) {
      const dx = Math.abs(trace.points[i]!.x - trace.points[i - 1]!.x);
      const dy = Math.abs(trace.points[i]!.y - trace.points[i - 1]!.y);
      expect(dx < 1e-6 || dy < 1e-6 || Math.abs(dx - dy) < 1e-6).toBe(true);
    }
  }
});

test('no two traces share a grid cell, except at the endpoints they meet on', () => {
  const ends = new Set<string>();
  for (const trace of sample.traces) {
    ends.add(cellOf(sample, trace.points[0]!));
    ends.add(cellOf(sample, trace.points[trace.points.length - 1]!));
  }
  const owner = new Map<string, number>();
  sample.traces.forEach((trace, index) => {
    const list = cells(sample, trace.points);
    list.slice(1, -1).forEach((cell) => {
      expect(owner.has(cell)).toBe(false);
      expect(ends.has(cell)).toBe(false);
      owner.set(cell, index);
    });
  });
  expect(owner.size).toBeGreaterThan(500);
});

test('nothing sits inside the keep-outs, the chip or the window margin', () => {
  const chip = chipFor(W, H);
  const half = 183 * chip.scale - 1;
  const box = { x: chip.x - half, y: chip.y - half, w: 2 * half, h: 2 * half };
  const forbidden = [...keepOutFor(W, H), box];
  const points = [
    ...sample.traces.flatMap((t) => t.points),
    ...sample.vias,
    ...sample.pads.map(center),
    ...sample.parts.flatMap((p) => [center(p.outline), ...p.pads.map(center)]),
  ];
  for (const p of points) {
    for (const rect of forbidden) expect(inside(p, rect)).toBe(false);
    expect(p.x).toBeGreaterThanOrEqual(12);
    expect(p.x).toBeLessThanOrEqual(W - 12);
    expect(p.y).toBeGreaterThanOrEqual(12);
    expect(p.y).toBeLessThanOrEqual(H - 12);
  }
});

test('every pin of the main chip starts at least two traces, with hops from the chip', () => {
  const chip = chipFor(W, H);
  const half = 183 * chip.scale;
  const buses = new Map<number, number>();
  for (const trace of sample.traces) {
    expect(trace.hops).toBeGreaterThanOrEqual(1);
    if (trace.hops === 1) buses.set(trace.group!, (buses.get(trace.group!) ?? 0) + 1);
  }
  expect([...buses.keys()].sort((a, b) => a - b)).toEqual(Array.from({ length: 12 }, (_, i) => i));
  for (const count of buses.values()) expect(count).toBeGreaterThanOrEqual(2);
  for (const trace of sample.traces.filter((t) => t.hops === 1)) {
    const p = trace.points[0]!;
    const gap = Math.max(Math.abs(p.x - chip.x), Math.abs(p.y - chip.y)) - half;
    expect(gap).toBeGreaterThanOrEqual(0);
    expect(gap).toBeLessThanOrEqual(sample.pitch * 1.5);
  }
});

test('trace endpoints land on a via, pad, part pad or the chip', () => {
  const chip = chipFor(W, H);
  const half = 183 * chip.scale;
  const targets = [...sample.vias, ...sample.pads.map(center), ...sample.parts.flatMap((p) => p.pads.map(center))];
  const onTarget = (p: Point) => targets.some((t) => near(t, p));
  for (const trace of sample.traces) {
    const last = trace.points[trace.points.length - 1]!;
    expect(onTarget(last)).toBe(true);
    const first = trace.points[0]!;
    const atChip =
      trace.hops === 1 && Math.max(Math.abs(first.x - chip.x), Math.abs(first.y - chip.y)) - half < sample.pitch * 1.5;
    expect(atChip || onTarget(first)).toBe(true);
  }
});

test('a 1600 by 900 board is complete, quick and well filled', () => {
  const start = performance.now();
  const b = make(W, H, 3);
  const ms = performance.now() - start;
  expect(ms).toBeLessThan(500);
  expect(b.traces.length).toBeGreaterThan(80);
  expect(b.parts.length).toBeGreaterThanOrEqual(4);
  expect(b.vias.length).toBeGreaterThan(20);
  for (const [w, h, seed] of [
    [1100, 700, 1],
    [500, 400, 2],
    [200, 150, 3],
    [3000, 1500, 4],
  ] as const) {
    expect(() => make(w, h, seed)).not.toThrow();
  }
});

test('pointAt runs from the start to the end and clamps', () => {
  for (const trace of sample.traces) {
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
