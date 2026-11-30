import type { Grid } from './board-grid';
import type { Random } from './board-random';
import type { Part, Rect } from './board-types';

/** A cell a trace can end on, with the direction it must be approached from ((0, 0): any, for a via). */
export type Terminal = { cx: number; cy: number; dx: number; dy: number; used: boolean; via: boolean };

/** A placed component and its terminals, grouped by side; `hops` is set once a trace reaches it. */
export type PartState = {
  part?: Part;
  cx: number;
  cy: number;
  sides: Terminal[][];
  hops?: number;
};

type Kind = 'chip' | 'connector' | 'resistor' | 'vias';
const SIDES = [
  [-1, 0],
  [1, 0],
  [0, -1],
  [0, 1],
] as const;

function padRect(grid: Grid, t: Terminal, long: number, short: number): Rect {
  const w = t.dx !== 0 ? long : short;
  const h = t.dx !== 0 ? short : long;
  return { x: grid.centerX(t.cx) - w / 2, y: grid.centerY(t.cy) - h / 2, w, h };
}

function sideTerminals(bx: number, by: number, bw: number, bh: number, side: number): Terminal[] {
  const [dx, dy] = SIDES[side]!;
  const out: Terminal[] = [];
  const length = dx !== 0 ? bh : bw;
  for (let i = 0; i < length; i++) {
    const cx = dx < 0 ? bx - 1 : dx > 0 ? bx + bw : bx + i;
    const cy = dy < 0 ? by - 1 : dy > 0 ? by + bh : by + i;
    out.push({ cx, cy, dx, dy, used: false, via: false });
  }
  return out;
}

/** Places up to `count` components (and `extra` small resistors and via clusters), blocking their cells. */
export function placeParts(grid: Grid, random: Random, count: number, extra: number): PartState[] {
  const states: PartState[] = [];
  const kinds: Kind[] = [];
  for (let i = 0; i < count; i++) kinds.push(i < 3 ? 'chip' : random.pick<Kind>(['chip', 'chip', 'connector']));
  for (let i = 0; i < extra; i++) kinds.push(i % 3 === 2 ? 'vias' : 'resistor');
  const p = grid.pitch;
  for (const kind of kinds) {
    for (let attempt = 0; attempt < 60; attempt++) {
      let bw = 1;
      let bh = 1;
      let sides: number[] = [];
      let vias = 0;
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
      } else if (kind === 'resistor') {
        sides = random.chance(0.5) ? [0, 1] : [2, 3];
      } else {
        vias = random.int(2, 4);
        bw = random.chance(0.5) ? vias : 1;
        bh = bw === 1 ? vias : 1;
      }
      const bx = random.int(2, grid.cols - bw - 3);
      const by = random.int(2, grid.rows - bh - 3);
      if (bx < 2 || by < 2) continue;
      let clear = true;
      for (let cy = by - 3; cy <= by + bh + 2 && clear; cy++) {
        for (let cx = bx - 3; cx <= bx + bw + 2; cx++) {
          if (grid.inside(cx, cy) && grid.cell(grid.index(cx, cy)) !== 0) {
            clear = false;
            break;
          }
        }
      }
      if (!clear) continue;
      for (let cy = by - 1; cy <= by + bh; cy++) {
        for (let cx = bx - 1; cx <= bx + bw; cx++) {
          if (kind === 'vias' && (cx < bx || cx >= bx + bw || cy < by || cy >= by + bh)) continue;
          grid.occupy(cx, cy, -1);
        }
      }
      const state: PartState = { cx: bx + bw / 2, cy: by + bh / 2, sides: [] };
      if (kind === 'vias') {
        const cells: Terminal[] = [];
        for (let i = 0; i < vias; i++) {
          cells.push({ cx: bx + (bw > 1 ? i : 0), cy: by + (bh > 1 ? i : 0), dx: 0, dy: 0, used: false, via: true });
        }
        state.sides = [cells];
      } else {
        const outline = { x: grid.originX + bx * p, y: grid.originY + by * p, w: bw * p, h: bh * p };
        const long = kind === 'resistor' ? 0.9 * p : 0.8 * p;
        const short = kind === 'resistor' ? 0.8 * p : 0.45 * p;
        if (kind === 'resistor') {
          const [a, b] = sides as [number, number];
          state.sides = [sideTerminals(bx, by, bw, bh, a), sideTerminals(bx, by, bw, bh, b)];
        } else {
          state.sides = sides.map((side) => sideTerminals(bx, by, bw, bh, side));
        }
        state.part = {
          kind,
          outline,
          pads: state.sides.flat().map((t) => padRect(grid, t, long, short)),
        };
      }
      states.push(state);
      break;
    }
  }
  return states;
}
