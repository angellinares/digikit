import type { Copper, Pair } from './board-copper';
import { dirIndex } from './board-grid';
import { isOpen, type PartState, type Terminal } from './board-parts';
import type { Point } from './board-types';

export const cellOf = (copper: Copper, t: Terminal) => copper.grid.index(t.cx, t.cy);
export const pairOf = (copper: Copper, from: Terminal, to: Terminal): Pair => ({
  from: cellOf(copper, from),
  force: dirIndex(from.dx, from.dy),
  goal: cellOf(copper, to),
});

const side = (p: Point, q: Point, r: Point) => Math.sign((q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x));

/** The goal window, reversed when two parallel traces from `starts` would cross on the way to it. */
export function uncrossed<T extends { x: number; y: number }>(starts: Point[], window: T[]): T[] {
  if (starts.length < 2) return window;
  const a = starts[0]!;
  const b = starts[starts.length - 1]!;
  const ga = window[0]!;
  const gb = window[window.length - 1]!;
  const crossing = side(a, ga, b) !== side(a, ga, gb) && side(b, gb, a) !== side(b, gb, ga);
  return crossing ? [...window].reverse() : window;
}

/** `count` consecutive unused terminals of a side, starting somewhere random; null when there is no such run. */
export function freeWindow(copper: Copper, terminals: Terminal[], count: number): Terminal[] | null {
  const starts: number[] = [];
  for (let s = 0; s + count <= terminals.length; s++) {
    if (terminals.slice(s, s + count).every((t) => !t.used && isOpen(copper.grid, t))) starts.push(s);
  }
  if (starts.length === 0) return null;
  const s = starts[copper.random.int(0, starts.length - 1)]!;
  return terminals.slice(s, s + count);
}

const centre = (copper: Copper, t: Terminal): Point => ({ x: copper.grid.centerX(t.cx), y: copper.grid.centerY(t.cy) });
const faces = (a: PartState, t: Terminal, b: PartState) => (b.cx - a.cx) * t.dx + (b.cy - a.cy) * t.dy > 0;

/**
 * Routes a bus of up to `count` parallel traces between facing sides of two parts. Tries the closest
 * pairs of sides first; true once one routed.
 */
export function linkParts(copper: Copper, a: PartState, b: PartState, count: number, hops: number): boolean {
  const options: { sa: Terminal[]; sb: Terminal[]; cost: number }[] = [];
  for (const sa of a.sides) {
    for (const sb of b.sides) {
      if (!faces(a, sa[0]!, b) || !faces(b, sb[0]!, a)) continue;
      const ca = centre(copper, sa[Math.floor(sa.length / 2)]!);
      const cb = centre(copper, sb[Math.floor(sb.length / 2)]!);
      options.push({ sa, sb, cost: Math.hypot(ca.x - cb.x, ca.y - cb.y) });
    }
  }
  options.sort((x, y) => x.cost - y.cost);
  let tries = 0;
  for (const { sa, sb } of options.slice(0, 3)) {
    for (let n = Math.min(count, sa.length, sb.length); n >= 1; n--) {
      const wa = freeWindow(copper, sa, n);
      const wb = wa && freeWindow(copper, sb, n);
      if (!wa || !wb) continue;
      const ma = centre(copper, wa[Math.floor(n / 2)]!);
      const mb = centre(copper, wb[Math.floor(n / 2)]!);
      const pitch = copper.grid.pitch;
      const toward = (from: Point, to: Point, t: Terminal) => (to.x - from.x) * t.dx + (to.y - from.y) * t.dy > pitch;
      if (!toward(ma, mb, wa[0]!) || !toward(mb, ma, wb[0]!)) continue;
      const ordered = uncrossed(
        wa.map((t) => centre(copper, t)),
        wb.map((t) => ({ ...centre(copper, t), t })),
      ).map((e) => e.t);
      const pairs = wa.map((t, i) => pairOf(copper, t, ordered[i]!));
      if (++tries > 3) return false;
      if (!copper.connect(pairs, { hops, noise: copper.noise })) continue;
      for (const t of [...wa, ...wb]) t.used = true;
      return true;
    }
  }
  return false;
}
