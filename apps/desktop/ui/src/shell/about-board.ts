export type Point = { x: number; y: number };
export type Trace = { points: Point[]; length: number };
export type Chip = { x: number; y: number; scale: number };

const MARGIN = 16;
const DIAGONAL = 24;
const PIN_ENDS = [200, 256, 312];
const PIN_OUTER = { low: 73, high: 439 };

const lengthOf = (points: Point[]) => {
  let length = 0;
  for (let i = 1; i < points.length; i++) {
    length += Math.hypot(points[i]!.x - points[i - 1]!.x, points[i]!.y - points[i - 1]!.y);
  }
  return length;
};

/** The twelve traces leaving the chip's pins, each made of horizontal, vertical and 45 degree segments. */
export function traces(width: number, height: number, chip: Chip): Trace[] {
  const map = (value: number, origin: number) => origin + (value - 256) * chip.scale;
  const stubs = [12, 26, 12];
  const out: Trace[] = [];

  // Left and right pins: stub outward, diagonal up or down, then horizontal to the edge.
  const fans = { left: [-1, -1, 1], right: [-1, 1, 1] };
  for (const side of ['left', 'right'] as const) {
    const outward = side === 'left' ? -1 : 1;
    const edge = side === 'left' ? MARGIN : width - MARGIN;
    PIN_ENDS.forEach((pin, index) => {
      const start = { x: map(side === 'left' ? PIN_OUTER.low : PIN_OUTER.high, chip.x), y: map(pin, chip.y) };
      const direction = fans[side][index]!;
      const corner = { x: start.x + outward * stubs[index]!, y: start.y };
      const room = direction < 0 ? corner.y - MARGIN : height - MARGIN - corner.y;
      const room_x = Math.abs(edge - corner.x);
      const d = Math.max(0, Math.min(DIAGONAL, room, room_x));
      const bend = { x: corner.x + outward * d, y: corner.y + direction * d };
      const points = [start, corner, bend, { x: edge, y: bend.y }];
      out.push({ points, length: lengthOf(points) });
    });
  }

  // Top and bottom pins: stub outward, diagonal toward the nearer side, then horizontal to the edge.
  const turns = { top: [-1, -1, 1], bottom: [-1, 1, 1] };
  for (const side of ['top', 'bottom'] as const) {
    const outward = side === 'top' ? -1 : 1;
    PIN_ENDS.forEach((pin, index) => {
      const start = { x: map(pin, chip.x), y: map(side === 'top' ? PIN_OUTER.low : PIN_OUTER.high, chip.y) };
      const turn = turns[side][index]!;
      const edge = turn < 0 ? MARGIN : width - MARGIN;
      const corner = { x: start.x, y: start.y + outward * stubs[index]! };
      const room = outward < 0 ? corner.y - MARGIN : height - MARGIN - corner.y;
      const d = Math.max(0, Math.min(DIAGONAL, room, Math.abs(edge - corner.x)));
      const bend = { x: corner.x + turn * d, y: corner.y + outward * d };
      const points = [start, corner, bend, { x: edge, y: bend.y }];
      out.push({ points, length: lengthOf(points) });
    });
  }
  return out;
}

/** The point `distance` along the trace, clamped to its ends. */
export function pointAt(trace: Trace, distance: number): Point {
  const { points } = trace;
  let left = Math.max(0, distance);
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!;
    const b = points[i]!;
    const segment = Math.hypot(b.x - a.x, b.y - a.y);
    if (left <= segment && segment > 0) {
      const f = left / segment;
      return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f };
    }
    left -= segment;
  }
  const last = points[points.length - 1]!;
  return { x: last.x, y: last.y };
}

const TAU = Math.PI * 2;

/** Vertical offsets (scene units, within 18) of the logo waveform at time `t` seconds; two slow drifting sines. */
export function waveform(t: number, samples: number): number[] {
  const a1 = 9 + 3 * Math.sin((TAU * t) / 9.3);
  const a2 = 4.5 + 1.5 * Math.sin((TAU * t) / 7.1 + 1);
  const p1 = (TAU * t) / 6.4;
  const p2 = -(TAU * t) / 10.7;
  const out: number[] = [];
  for (let i = 0; i < samples; i++) {
    const u = samples > 1 ? i / (samples - 1) : 0;
    const window = 0.3 + 0.7 * Math.sin(Math.PI * u);
    out.push(window * (a1 * Math.sin(TAU * 1.5 * u + p1) + a2 * Math.sin(TAU * 3.5 * u + p2)));
  }
  return out;
}

const WEIGHTS = [0.6, 0.7, 0.85, 1, 0.85, 0.7, 0.6];
const PERIODS = [
  [3.1, 5.3, 8.7],
  [4.3, 6.7, 3.7],
  [5.9, 3.3, 7.9],
  [3.7, 8.3, 4.9],
  [6.1, 4.1, 8.9],
  [3.9, 7.3, 5.1],
  [4.7, 3.5, 6.3],
];

/** Heights (6 to 44) of the seven spectrum bars at time `t` seconds, a slow procedural signal. */
export function bars(t: number): number[] {
  return WEIGHTS.map((weight, i) => {
    const periods = PERIODS[i]!;
    let sum = 0;
    periods.forEach((period, k) => {
      sum += Math.sin((TAU * t) / period + i * 1.3 + k * 2.1);
    });
    const unit = 0.5 + 0.5 * (sum / periods.length);
    return 6 + 38 * weight * (0.15 + 0.85 * unit);
  });
}
