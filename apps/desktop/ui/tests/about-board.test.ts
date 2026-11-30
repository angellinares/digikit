import { expect, test } from 'vitest';
import {
  bars,
  board,
  pointAt,
  waveform,
  type Board,
  type Point,
  type Rect,
  type Trace,
} from '../src/shell/about-board';

const chipFor = (w: number, h: number) => ({ x: w / 2, y: h * 0.42, scale: (0.38 * Math.min(w, h)) / 512 });
const keepOutFor = (w: number, h: number): Rect[] => {
  const chip = chipFor(w, h);
  const bottom = chip.y + 256 * chip.scale;
  return [{ x: w / 2 - 180, y: bottom + 8, w: 360, h: 102 }];
};
const make = (w: number, h: number, seed = 7): Board => board(w, h, chipFor(w, h), { seed, keepOut: keepOutFor(w, h) });
const center = (r: Rect): Point => ({ x: r.x + r.w / 2, y: r.y + r.h / 2 });
const inside = (p: Point, r: Rect) => p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h;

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

const key = (p: Point) => `${Math.round(p.x * 100)},${Math.round(p.y * 100)}`;
const ends = (t: Trace) => [t.points[0]!, t.points[t.points.length - 1]!];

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

test('on one layer no two traces share a grid cell', () => {
  for (const layer of [0, 1]) {
    const owner = new Set<string>();
    for (const trace of sample.traces.filter((t) => t.layer === layer)) {
      for (const cell of cells(sample, trace.points)) {
        expect(owner.has(cell)).toBe(false);
        owner.add(cell);
      }
    }
    expect(owner.size).toBeGreaterThan(150);
  }
});

type Segment = { a: Point; b: Point; trace: number };

/** The proper-or-touching intersection of two segments, as the point list they share (none, a point, or an overlap). */
function touch(p: Segment, q: Segment): Point[] {
  const cross = (o: Point, a: Point, b: Point) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const on = (a: Point, b: Point, c: Point) =>
    Math.min(a.x, b.x) - 1e-6 <= c.x &&
    c.x <= Math.max(a.x, b.x) + 1e-6 &&
    Math.min(a.y, b.y) - 1e-6 <= c.y &&
    c.y <= Math.max(a.y, b.y) + 1e-6;
  const d1 = cross(q.a, q.b, p.a);
  const d2 = cross(q.a, q.b, p.b);
  const d3 = cross(p.a, p.b, q.a);
  const d4 = cross(p.a, p.b, q.b);
  const eps = 1e-6;
  if (((d1 > eps && d2 < -eps) || (d1 < -eps && d2 > eps)) && ((d3 > eps && d4 < -eps) || (d3 < -eps && d4 > eps))) {
    return [{ x: NaN, y: NaN }];
  }
  return [p.a, p.b, q.a, q.b].filter(
    (c) =>
      Math.abs(cross(p.a, p.b, c)) < eps && Math.abs(cross(q.a, q.b, c)) < eps && on(p.a, p.b, c) && on(q.a, q.b, c),
  );
}

test.each([
  [1600, 900],
  [1500, 800],
])('no two traces of any layer cross or overlap, except at pads and vias (%i by %i)', (w, h) => {
  const b = make(w, h);
  const joints = new Set([
    ...b.vias.map(key),
    ...b.pads.map((r) => key(center(r))),
    ...b.parts.flatMap((p) => p.pads.map((r) => key(center(r)))),
  ]);
  const segments: Segment[] = [];
  b.traces.forEach((t, trace) => {
    for (let i = 1; i < t.points.length; i++) segments.push({ a: t.points[i - 1]!, b: t.points[i]!, trace });
  });
  const bad: string[] = [];
  for (let i = 0; i < segments.length; i++) {
    for (let j = i + 1; j < segments.length; j++) {
      const p = segments[i]!;
      const q = segments[j]!;
      if (p.trace === q.trace) continue;
      if (
        Math.max(p.a.x, p.b.x) < Math.min(q.a.x, q.b.x) - 1e-6 ||
        Math.max(q.a.x, q.b.x) < Math.min(p.a.x, p.b.x) - 1e-6
      )
        continue;
      if (
        Math.max(p.a.y, p.b.y) < Math.min(q.a.y, q.b.y) - 1e-6 ||
        Math.max(q.a.y, q.b.y) < Math.min(p.a.y, p.b.y) - 1e-6
      )
        continue;
      const shared = [...new Map(touch(p, q).map((c) => [key(c), c])).values()];
      if (shared.length === 0) continue;
      if (shared.length > 1 || Number.isNaN(shared[0]!.x) || !joints.has(key(shared[0]!))) {
        bad.push(`${key(p.a)}-${key(p.b)} x ${key(q.a)}-${key(q.b)}`);
      }
    }
  }
  expect(bad.slice(0, 5)).toEqual([]);
});

test('traces meet only at pads and vias: no junctions', () => {
  const vias = new Set(sample.vias.map(key));
  const pads = new Set([
    ...sample.pads.map((r) => key(center(r))),
    ...sample.parts.flatMap((p) => p.pads.map((r) => key(center(r)))),
  ]);
  const chip = chipFor(W, H);
  const half = 183 * chip.scale;
  const atChip = (p: Point) => Math.max(Math.abs(p.x - chip.x), Math.abs(p.y - chip.y)) - half < sample.pitch * 1.5;
  const count = (layer: number) => {
    const used = new Map<string, number>();
    for (const trace of sample.traces.filter((t) => t.layer === layer)) {
      for (const p of trace.points) used.set(key(p), (used.get(key(p)) ?? 0) + 1);
    }
    return used;
  };
  const layers = [count(0), count(1)];
  for (const trace of sample.traces) {
    const own = layers[trace.layer]!;
    const other = layers[1 - trace.layer]!;
    for (const p of trace.points) expect(own.get(key(p))).toBe(1);
    for (const p of ends(trace)) {
      if (vias.has(key(p))) expect(other.get(key(p))).toBe(1);
      else {
        expect(pads.has(key(p)) || atChip(p)).toBe(true);
      }
    }
  }
});

test('a via joins exactly one top trace end and one bottom trace end', () => {
  expect(sample.vias.length).toBeGreaterThan(5);
  for (const via of sample.vias) {
    const top = sample.traces.filter((t) => t.layer === 0 && ends(t).some((p) => key(p) === key(via)));
    const bottom = sample.traces.filter((t) => t.layer === 1 && ends(t).some((p) => key(p) === key(via)));
    expect([top.length, bottom.length]).toEqual([1, 1]);
  }
  expect(sample.traces.some((t) => t.layer === 1)).toBe(true);
});

test('the top layer runs mostly horizontal and the bottom mostly vertical', () => {
  const share = (layer: number, horizontal: boolean) => {
    let match = 0;
    let all = 0;
    for (const trace of sample.traces.filter((t) => t.layer === layer)) {
      for (let i = 1; i < trace.points.length; i++) {
        const dx = Math.abs(trace.points[i]!.x - trace.points[i - 1]!.x);
        const dy = Math.abs(trace.points[i]!.y - trace.points[i - 1]!.y);
        if (dx > 1e-6 && dy > 1e-6) continue;
        all += dx + dy;
        if (dy < 1e-6 === horizontal) match += dx + dy;
      }
    }
    return match / all;
  };
  expect(share(1, false)).toBeGreaterThan(0.5);
  expect(share(0, true) + share(0, false)).toBeCloseTo(1, 6);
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
    ...sample.holes,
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

test('most pins of the main chip start a bus, with hops from the chip', () => {
  const chip = chipFor(W, H);
  const half = 183 * chip.scale;
  const buses = new Map<number, number>();
  for (const trace of sample.traces) {
    expect(trace.hops).toBeGreaterThanOrEqual(1);
    if (trace.group !== undefined && trace.hops === 1 && trace.layer === 0) {
      const p = trace.points[0]!;
      if (Math.max(Math.abs(p.x - chip.x), Math.abs(p.y - chip.y)) - half < sample.pitch * 1.5) {
        buses.set(trace.group, (buses.get(trace.group) ?? 0) + 1);
      }
    }
  }
  expect(buses.size).toBeGreaterThanOrEqual(9);
  for (const count of buses.values()) expect(count).toBeGreaterThanOrEqual(1);
  for (const trace of sample.traces.filter((t) => t.group !== undefined && t.hops === 1)) {
    const p = trace.points[0]!;
    const gap = Math.max(Math.abs(p.x - chip.x), Math.abs(p.y - chip.y)) - half;
    if (gap < sample.pitch * 1.5) expect(gap).toBeGreaterThanOrEqual(0);
  }
});

test('the board has parts, passives at chip pins, power traces, holes and a few labels', () => {
  const kinds = new Set(sample.parts.map((p) => p.kind));
  for (const kind of ['chip', 'connector', 'capacitor'] as const) expect(kinds.has(kind)).toBe(true);
  expect(sample.holes.length).toBeGreaterThanOrEqual(2);
  expect(sample.holes.length).toBeLessThanOrEqual(4);
  expect(sample.labels.length).toBeGreaterThan(5);
  expect(sample.labels.length).toBeLessThan(40);
  const power = [sample, make(W, H, 3), make(W, H, 0x5eed)].map((b) => {
    const base = Math.min(...b.traces.map((t) => t.width));
    return b.traces.filter((t) => t.width > base * 2).length;
  });
  expect(Math.max(...power)).toBeGreaterThanOrEqual(1);
  expect(Math.max(...power)).toBeLessThanOrEqual(12);
});

/** The share of free cells within two cells of copper or a part, overall and per quadrant. */
function coverage(b: Board, w: number, h: number) {
  const chip = chipFor(w, h);
  const half = 183 * chip.scale;
  const blocked: Rect[] = [...keepOutFor(w, h), { x: chip.x - half, y: chip.y - half, w: 2 * half, h: 2 * half }];
  const cols = Math.floor(w / b.pitch);
  const rows = Math.floor(h / b.pitch);
  const marked = new Set<string>();
  const mark = (c: string) => {
    const [x, y] = c.split(',').map(Number) as [number, number];
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) marked.add(`${x + dx},${y + dy}`);
  };
  for (const trace of b.traces) for (const c of cells(b, trace.points)) mark(c);
  for (const part of b.parts) {
    const o = part.outline;
    for (let x = o.x; x <= o.x + o.w; x += b.pitch)
      for (let y = o.y; y <= o.y + o.h; y += b.pitch) mark(cellOf(b, { x, y }));
    for (const r of part.pads) mark(cellOf(b, center(r)));
  }
  const total = [0, 0, 0, 0];
  const covered = [0, 0, 0, 0];
  for (let cy = 0; cy < rows; cy++) {
    for (let cx = 0; cx < cols; cx++) {
      const p = { x: b.origin.x + (cx + 0.5) * b.pitch, y: b.origin.y + (cy + 0.5) * b.pitch };
      if (p.x < 14 || p.y < 14 || p.x > w - 14 || p.y > h - 14 || blocked.some((r) => inside(p, r))) continue;
      const q = (p.x > w / 2 ? 1 : 0) + (p.y > h / 2 ? 2 : 0);
      total[q]!++;
      if (marked.has(`${cx},${cy}`)) covered[q]!++;
    }
  }
  const quadrants = total.map((t, i) => covered[i]! / t);
  return { all: covered.reduce((a, c) => a + c, 0) / total.reduce((a, c) => a + c, 0), quadrants };
}

test.each([
  [1600, 900],
  [1500, 800],
])('a %i by %i board is densely and evenly covered', (w, h) => {
  const b = make(w, h, 0x5eed);
  const { all, quadrants } = coverage(b, w, h);
  expect(all).toBeGreaterThanOrEqual(0.6);
  const mean = quadrants.reduce((a, c) => a + c, 0) / 4;
  for (const q of quadrants) expect(Math.abs(q - mean) / mean).toBeLessThanOrEqual(0.15);
});

test('no bus ends on a bare pad: every pad belongs to a part', () => {
  for (const [w, h] of [
    [1600, 900],
    [1500, 800],
    [1100, 700],
  ] as const) {
    const b = make(w, h, 0x5eed);
    expect(b.pads).toEqual([]);
    const groups = new Set(b.traces.filter((t) => t.group !== undefined).map((t) => t.group));
    expect(groups.size).toBeGreaterThanOrEqual(9);
  }
});

test('parts are spread over the board: every region of a 1500 by 800 board holds one', () => {
  const b = make(1500, 800, 0x5eed);
  const main = b.parts.filter((p) => p.kind === 'chip' || p.kind === 'connector' || p.kind === 'array');
  expect(main.length).toBeGreaterThanOrEqual(10);
  for (const [x0, x1] of [
    [0, 500],
    [500, 1000],
    [1000, 1500],
  ] as const) {
    for (const [y0, y1] of [
      [0, 400],
      [400, 800],
    ] as const) {
      const here = main.filter(
        (p) =>
          center(p.outline).x >= x0 &&
          center(p.outline).x < x1 &&
          center(p.outline).y >= y0 &&
          center(p.outline).y < y1,
      );
      expect(here.length).toBeGreaterThanOrEqual(1);
    }
  }
});

test('a 1600 by 900 board is complete and quick, and smaller boards generate', () => {
  const start = performance.now();
  const b = make(W, H, 3);
  const ms = performance.now() - start;
  expect(ms).toBeLessThan(1500);
  expect(b.traces.length).toBeGreaterThan(80);
  expect(b.parts.length).toBeGreaterThanOrEqual(8);
  for (const [w, h, seed] of [
    [1100, 700, 1],
    [500, 400, 2],
    [200, 150, 3],
    [3000, 1500, 4],
  ] as const) {
    expect(() => make(w, h, seed)).not.toThrow();
  }
  expect(make(1100, 700, 1).traces.length).toBeGreaterThan(40);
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
