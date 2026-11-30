import { DX, DY, type Grid } from './board-grid';

export type RouteOptions = {
  /** Extra cost per cell (0 up to `noiseAmp`), looked up by cell index; buses share one so they bend together. */
  noise?: (cx: number, cy: number) => number;
  turnCost?: number;
  limit?: number;
  /** Heuristic weight: above 1 trades a slightly longer path for far fewer cells searched. */
  weight?: number;
  /** Cost of a layer change; none when left out. */
  viaCost?: number;
  /** Cost factor of a straight step against the layer's preferred direction (top: vertical, bottom: horizontal). */
  against?: number;
};

/** A routed path: the cells in order and the layer (0 top, 1 bottom) of each; a layer change repeats its cell. */
export type Path = { cells: number[]; layers: number[] };

/**
 * Finds paths over free cells of two layers that move only in the eight grid directions and turn at most 45
 * degrees per step. Paths start and end on the top layer (the pads).
 */
export class Router {
  private readonly dist: Float64Array;
  private readonly stamp: Int32Array;
  private readonly prev: Int32Array;
  private readonly keys = new Float64Array(300000);
  private readonly vals = new Int32Array(300000);
  private readonly gs = new Float64Array(300000);
  private run = 0;

  constructor(private readonly grid: Grid) {
    const n = grid.cols * grid.rows * 16;
    this.dist = new Float64Array(n);
    this.stamp = new Int32Array(n);
    this.prev = new Int32Array(n);
  }

  /** The path from `from` to `goal`, or null. `force` fixes the first direction (-1 allows any). The ends may be blocked. */
  route(from: number, force: number, goal: number, options: RouteOptions = {}): Path | null {
    const { grid } = this;
    const { cols } = grid;
    const turn = options.turnCost ?? 3;
    const limit = options.limit ?? 40000;
    const weight = options.weight ?? 1.5;
    const viaCost = options.viaCost ?? Infinity;
    const against = options.against ?? 1.6;
    const gx = goal % cols;
    const gy = Math.floor(goal / cols);
    const keys = this.keys;
    const vals = this.vals;
    const gs = this.gs;
    let size = 0;
    const push = (f: number, g: number, s: number) => {
      if (size >= keys.length) return;
      let i = size++;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (keys[p]! <= f) break;
        keys[i] = keys[p]!;
        vals[i] = vals[p]!;
        gs[i] = gs[p]!;
        i = p;
      }
      keys[i] = f;
      vals[i] = s;
      gs[i] = g;
    };
    let popG = 0;
    const pop = () => {
      const top = vals[0]!;
      popG = gs[0]!;
      size--;
      if (size > 0) {
        const f = keys[size]!;
        const v = vals[size]!;
        const g = gs[size]!;
        let i = 0;
        for (;;) {
          let m = 2 * i + 1;
          if (m >= size) break;
          if (m + 1 < size && keys[m + 1]! < keys[m]!) m++;
          if (keys[m]! >= f) break;
          keys[i] = keys[m]!;
          vals[i] = vals[m]!;
          gs[i] = gs[m]!;
          i = m;
        }
        keys[i] = f;
        vals[i] = v;
        gs[i] = g;
      }
      return top;
    };
    const h = (cx: number, cy: number) => {
      const dx = Math.abs(cx - gx);
      const dy = Math.abs(cy - gy);
      return weight * (dx + dy - 0.586 * Math.min(dx, dy));
    };
    this.run++;
    const fx = from % cols;
    const fy = Math.floor(from / cols);
    for (let d = 0; d < 8; d++) {
      if (force >= 0 && d !== force) continue;
      const s = (from << 4) + d;
      this.stamp[s] = this.run;
      this.dist[s] = 0;
      this.prev[s] = -1;
      push(h(fx, fy), 0, s);
    }
    let expanded = 0;
    while (size > 0 && expanded++ < limit) {
      const s = pop();
      const g = popG;
      if (g > this.dist[s]!) continue;
      const cell = s >> 4;
      const layer = (s >> 3) & 1;
      const dir = s & 7;
      if (cell === goal) {
        const cells: number[] = [];
        const layers: number[] = [];
        for (let cur = s; cur >= 0; cur = this.prev[cur]!) {
          const c = cur >> 4;
          const l = (cur >> 3) & 1;
          if (cells[cells.length - 1] !== c || layers[layers.length - 1] !== l) {
            cells.push(c);
            layers.push(l);
          }
        }
        return { cells: cells.reverse(), layers: layers.reverse() };
      }
      const cx = cell % cols;
      const cy = Math.floor(cell / cols);
      for (let turnStep = 0; turnStep < 3; turnStep++) {
        const nd = turnStep === 0 ? dir : turnStep === 1 ? (dir + 1) & 7 : (dir + 7) & 7;
        const nx = cx + DX[nd]!;
        const ny = cy + DY[nd]!;
        if (!grid.inside(nx, ny)) continue;
        const ni = grid.index(nx, ny);
        if (ni !== goal && grid.cell(ni, layer) !== 0) continue;
        if (ni === goal && layer !== 0) continue;
        if (nd & 1 && grid.diagonalBlocked(cx, cy, nd, layer)) continue;
        const wrong = layer === 0 ? (nd & 3) === 2 : (nd & 3) === 0;
        const step = (nd & 1 ? 1.414 : 1) * (1 + (options.noise ? options.noise(nx, ny) : 0)) * (wrong ? against : 1);
        const ng = g + step + (nd !== dir ? turn : 0);
        const ns = (ni << 4) + (layer << 3) + nd;
        if (this.stamp[ns] === this.run && this.dist[ns]! <= ng) continue;
        this.stamp[ns] = this.run;
        this.dist[ns] = ng;
        this.prev[ns] = s;
        push(ng + h(nx, ny), ng, ns);
      }
      if (viaCost < Infinity && cell !== from && cell !== goal && grid.cell(cell, 1 - layer) === 0) {
        const ng = g + viaCost;
        const ns = (cell << 4) + ((1 - layer) << 3) + dir;
        if (this.stamp[ns] !== this.run || this.dist[ns]! > ng) {
          this.stamp[ns] = this.run;
          this.dist[ns] = ng;
          this.prev[ns] = s;
          push(ng + h(cx, cy), ng, ns);
        }
      }
    }
    return null;
  }
}
