import type { Grid } from './board-grid';
import type { Random } from './board-random';
import type { Part, PartKind, Rect } from './board-types';

/** A cell a trace can end on, with the direction it leaves its part. */
export type Terminal = { cx: number; cy: number; dx: number; dy: number; used: boolean };

/** A placed component and its terminals, grouped by side; `hops` is set once a net reaches it. */
export type PartState = { part: Part; cx: number; cy: number; sides: Terminal[][]; hops?: number };

const SIDES = [
  [-1, 0],
  [1, 0],
  [0, -1],
  [0, 1],
] as const;
const PREFIX: Record<PartKind, string> = { chip: 'U', connector: 'J', array: 'RN', capacitor: 'C', resistor: 'R' };

/** Reference designators that climb with some gaps, like a real schematic's. */
export class Refs {
  private readonly count: Partial<Record<PartKind, number>> = {};

  constructor(private readonly random: Random) {}

  next(kind: PartKind): string {
    const n = (this.count[kind] ?? (kind === 'chip' ? 1 : 0)) + this.random.int(1, kind === 'capacitor' ? 4 : 2);
    this.count[kind] = n;
    return `${PREFIX[kind]}${n}`;
  }
}

/** The pad of a terminal cell; the long side points away from the part for a chip lead. */
export function padRect(grid: Grid, cx: number, cy: number, horizontal: boolean, long: number, short: number): Rect {
  const w = horizontal ? long : short;
  const h = horizontal ? short : long;
  return { x: grid.centerX(cx) - w / 2, y: grid.centerY(cy) - h / 2, w, h };
}

function sideTerminals(bx: number, by: number, bw: number, bh: number, side: number): Terminal[] {
  const [dx, dy] = SIDES[side]!;
  const out: Terminal[] = [];
  const length = dx !== 0 ? bh : bw;
  for (let i = 0; i < length; i++) {
    const cx = dx < 0 ? bx - 1 : dx > 0 ? bx + bw : bx + i;
    const cy = dy < 0 ? by - 1 : dy > 0 ? by + bh : by + i;
    out.push({ cx, cy, dx, dy, used: false });
  }
  return out;
}

/** True while the cell in front of a terminal (or either diagonal in front of it) is free for a trace to leave or arrive by. */
export function isOpen(grid: Grid, t: Terminal): boolean {
  const fx = t.cx + t.dx;
  const fy = t.cy + t.dy;
  return t.dx !== 0
    ? grid.isFree(fx, fy) || grid.isFree(fx, fy - 1) || grid.isFree(fx, fy + 1)
    : grid.isFree(fx, fy) || grid.isFree(fx - 1, fy) || grid.isFree(fx + 1, fy);
}

export type PartPlan = { chips: number; connectors: number; arrays: number };

/** Places the satellite parts (chips, connectors, resistor arrays), blocking their cells. */
export function placeParts(grid: Grid, random: Random, refs: Refs, plan: PartPlan): PartState[] {
  const states: PartState[] = [];
  const kinds: PartKind[] = [];
  for (let i = 0; i < plan.chips; i++) kinds.push('chip');
  for (let i = 0; i < plan.connectors; i++) kinds.push('connector');
  for (let i = 0; i < plan.arrays; i++) kinds.push('array');
  random.shuffle(kinds);
  kinds.sort((a, b) => Number(b === 'chip') - Number(a === 'chip'));
  const p = grid.pitch;
  for (const kind of kinds) {
    for (let attempt = 0; attempt < 80; attempt++) {
      let bw: number;
      let bh: number;
      let sides: number[];
      if (kind === 'chip') {
        bw = random.int(4, 7);
        bh = random.chance(0.5) ? bw : random.int(4, 7);
        sides = random.shuffle([0, 1, 2, 3]).slice(0, random.int(2, 4));
      } else if (kind === 'connector') {
        const length = random.int(8, 12);
        const vertical = random.chance(0.5);
        bw = vertical ? 2 : length;
        bh = vertical ? length : 2;
        sides = [vertical ? random.int(0, 1) : random.int(2, 3)];
      } else {
        const rows = random.int(2, 4);
        const vertical = random.chance(0.5);
        bw = vertical ? 1 : rows;
        bh = vertical ? rows : 1;
        sides = vertical ? [0, 1] : [2, 3];
      }
      const clear = kind === 'chip' ? 6 : 3;
      const bx = random.int(2, grid.cols - bw - 3);
      const by = random.int(2, grid.rows - bh - 3);
      if (bx < 2 || by < 2) continue;
      let free = true;
      for (let cy = by - clear; cy < by + bh + clear && free; cy++) {
        for (let cx = bx - clear; cx < bx + bw + clear; cx++) {
          if (grid.inside(cx, cy) && grid.cell(grid.index(cx, cy)) !== 0) {
            free = false;
            break;
          }
        }
      }
      if (!free) continue;
      for (let cy = by - 1; cy <= by + bh; cy++) for (let cx = bx - 1; cx <= bx + bw; cx++) grid.occupyAll(cx, cy, -1);
      const sideLists = sides.map((side) => sideTerminals(bx, by, bw, bh, side));
      const long = kind === 'array' ? 0.8 * p : 0.8 * p;
      const short = kind === 'array' ? 0.6 * p : 0.45 * p;
      const pads = sideLists.flat().map((t) => padRect(grid, t.cx, t.cy, t.dx !== 0, long, short));
      const outline = { x: grid.originX + bx * p, y: grid.originY + by * p, w: bw * p, h: bh * p };
      states.push({
        cx: bx + bw / 2,
        cy: by + bh / 2,
        sides: sideLists,
        part: { kind, ref: refs.next(kind), outline, pads },
      });
      break;
    }
  }
  return states;
}
