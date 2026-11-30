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

export type Bounds = { x0: number; y0: number; x1: number; y1: number };
export type PlaceKind = 'chip' | 'connector' | 'array' | 'passive';

/**
 * Tries to place one part with its body inside `bounds` (cell rectangle) and its surroundings free, blocking
 * its cells. `small` makes chips and arrays compact (fillers for gaps).
 */
export function placeIn(
  grid: Grid,
  random: Random,
  refs: Refs,
  kind: PlaceKind,
  bounds: Bounds,
  small = false,
): PartState | null {
  const p = grid.pitch;
  for (let attempt = 0; attempt < 40; attempt++) {
    let bw: number;
    let bh: number;
    let sides: number[];
    let partKind: PartKind = kind === 'passive' ? 'resistor' : kind;
    if (kind === 'chip') {
      bw = small ? random.int(3, 4) : random.int(4, 7);
      bh = random.chance(0.5) ? bw : small ? random.int(3, 4) : random.int(4, 7);
      sides = random.shuffle([0, 1, 2, 3]).slice(0, random.int(2, small ? 3 : 4));
    } else if (kind === 'connector') {
      const length = random.int(8, 12);
      const vertical = random.chance(0.5);
      bw = vertical ? 2 : length;
      bh = vertical ? length : 2;
      sides = [vertical ? random.int(0, 1) : random.int(2, 3)];
    } else {
      const rows = kind === 'passive' ? 1 : random.int(2, 4);
      const vertical = random.chance(0.5);
      bw = vertical ? 1 : rows;
      bh = vertical ? rows : 1;
      sides = vertical ? [0, 1] : [2, 3];
      if (kind === 'passive' && random.chance(0.5)) partKind = 'capacitor';
    }
    const clear = kind === 'chip' ? 4 : 2;
    const x0 = Math.max(2, bounds.x0);
    const y0 = Math.max(2, bounds.y0);
    const xmax = Math.min(grid.cols - bw - 3, bounds.x1 - bw);
    const ymax = Math.min(grid.rows - bh - 3, bounds.y1 - bh);
    if (xmax < x0 || ymax < y0) continue;
    const bx = random.int(x0, xmax);
    const by = random.int(y0, ymax);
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
    const long = 0.8 * p;
    const short = kind === 'array' || kind === 'passive' ? 0.6 * p : 0.45 * p;
    const pads = sideLists.flat().map((t) => padRect(grid, t.cx, t.cy, t.dx !== 0, long, short));
    const outline = { x: grid.originX + bx * p, y: grid.originY + by * p, w: bw * p, h: bh * p };
    return {
      cx: bx + bw / 2,
      cy: by + bh / 2,
      sides: sideLists,
      part: { kind: partKind, ref: refs.next(partKind), outline, pads },
    };
  }
  return null;
}

/**
 * The first parts, spread evenly: the board is cut into sectors (about 380 by 270 px), and each sector that
 * is mostly free gets one or two parts at seeded positions inside it.
 */
export function placeSectors(grid: Grid, random: Random, refs: Refs): PartState[] {
  const cols = Math.max(2, Math.round((grid.cols * grid.pitch) / 380));
  const rows = Math.max(2, Math.round((grid.rows * grid.pitch) / 270));
  const states: PartState[] = [];
  let connectors = 0;
  for (let sy = 0; sy < rows; sy++) {
    for (let sx = 0; sx < cols; sx++) {
      const bounds = {
        x0: Math.floor((sx * grid.cols) / cols),
        y0: Math.floor((sy * grid.rows) / rows),
        x1: Math.floor(((sx + 1) * grid.cols) / cols),
        y1: Math.floor(((sy + 1) * grid.rows) / rows),
      };
      let free = 0;
      for (let cy = bounds.y0; cy < bounds.y1; cy++) {
        for (let cx = bounds.x0; cx < bounds.x1; cx++) if (grid.isFree(cx, cy)) free++;
      }
      const share = free / ((bounds.x1 - bounds.x0) * (bounds.y1 - bounds.y0));
      if (share < 0.45) continue;
      const kinds: PlaceKind[] = [];
      const edge = sx === 0 || sy === 0 || sx === cols - 1 || sy === rows - 1;
      kinds.push(connectors < 2 && edge && random.chance(0.4) ? 'connector' : 'chip');
      if (share > 0.7 || random.chance(0.5)) kinds.push(random.chance(0.4) ? 'array' : 'chip');
      for (const kind of kinds) {
        const state = placeIn(grid, random, refs, kind, bounds);
        if (!state) continue;
        if (kind === 'connector') connectors++;
        states.push(state);
      }
    }
  }
  if (connectors === 0) {
    const state = placeIn(grid, random, refs, 'connector', { x0: 2, y0: 2, x1: grid.cols - 2, y1: grid.rows - 2 });
    if (state) states.push(state);
  }
  return states;
}
