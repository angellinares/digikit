export { BoardCache } from './board-cache';
export { board, boardPitch } from './board-router';
export type { Board, BoardOptions, Chip, Hole, Label, Part, Point, Rect, Trace, Via } from './board-types';
import type { Point, Trace } from './board-types';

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
