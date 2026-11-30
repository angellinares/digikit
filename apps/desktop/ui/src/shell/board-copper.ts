import { Router, type Path, type RouteOptions } from './board-astar';
import { DX, DY, type Grid } from './board-grid';
import type { Random } from './board-random';
import type { Layer, Point, Rect, Trace, Via } from './board-types';

/** One trace to route: from a cell (leaving in direction `force`) to a goal cell; `prefix` is a cell drawn before `from`. */
export type Pair = { from: number; force: number; goal: number; id?: number; prefix?: number };
export type Connect = RouteOptions & { hops: number; width?: number; group?: number };

/**
 * The copper of a board under construction: routes nets with the layered A*, claims their cells and turns each
 * path into traces (one per layer run) and vias. Nets are all-or-nothing, and a path never shares a cell with another.
 */
export class Copper {
  readonly traces: Trace[] = [];
  readonly vias = new Map<number, Via>();
  readonly pads: Rect[] = [];
  readonly router: Router;
  readonly lineWidth: number;
  /** Extra cost per cell shared by the nets of the board, so they bend in the same places. */
  readonly noise: (cx: number, cy: number) => number;
  private id = 1;

  constructor(
    readonly grid: Grid,
    readonly random: Random,
  ) {
    this.router = new Router(grid);
    this.lineWidth = Math.max(1.2, grid.pitch * 0.22);
    this.noise = this.noiseField(0);
  }

  /** A blocky random cost field (0 up to `amplitude`) that makes a group of traces bend together. */
  noiseField(amplitude: number): (cx: number, cy: number) => number {
    const { grid, random } = this;
    const block = 5;
    const w = Math.ceil(grid.cols / block);
    const field = Array.from({ length: w * Math.ceil(grid.rows / block) }, () => random.next() * amplitude);
    return (cx, cy) => field[Math.floor(cy / block) * w + Math.floor(cx / block)]!;
  }

  newId(): number {
    return this.id++;
  }

  /** Routes every pair or none; true when all were routed and drawn. */
  connect(pairs: Pair[], options: Connect): boolean {
    const { grid } = this;
    const taken: { cell: number; layer: number }[] = [];
    const paths: { path: Path; pair: Pair }[] = [];
    let ok = true;
    // The trace nearest the side the bus turns to goes first: it turns inside the others instead of cutting across their fronts.
    const { cols } = grid;
    const at = (cell: number) => ({ x: cell % cols, y: Math.floor(cell / cols) });
    const mean = (cells: number[]) => ({
      x: cells.reduce((sum, c) => sum + at(c).x, 0) / cells.length,
      y: cells.reduce((sum, c) => sum + at(c).y, 0) / cells.length,
    });
    const start = mean(pairs.map((p) => p.from));
    const goal = mean(pairs.map((p) => p.goal));
    const along = pairs[0]!.force >= 0 ? { x: DX[pairs[0]!.force]!, y: DY[pairs[0]!.force]! } : { x: 0, y: 0 };
    const dot = (goal.x - start.x) * along.x + (goal.y - start.y) * along.y;
    const perp = { x: goal.x - start.x - dot * along.x, y: goal.y - start.y - dot * along.y };
    const lateral = (p: Pair) => (at(p.from).x - start.x) * perp.x + (at(p.from).y - start.y) * perp.y;
    const sorted = [...pairs].sort((a, b) => lateral(b) - lateral(a));
    for (const pair of sorted) {
      const path = this.router.route(pair.from, pair.force, pair.goal, {
        limit: 1200,
        weight: 5,
        viaCost: 9,
        against: 3,
        ...options,
      });
      // A path owns its cells on both layers: it may repeat a cell only at a via (the same cell twice in a row).
      const seen = new Set<number>();
      if (!path || path.cells.some((cell, k) => cell !== path.cells[k - 1] && seen.size === seen.add(cell).size)) {
        ok = false;
        break;
      }
      const id = pair.id ?? this.newId();
      path.cells.forEach((cell, k) => {
        const layer = path.layers[k]!;
        if (grid.cell(cell, layer) !== 0) return;
        grid.occupy(cell % grid.cols, Math.floor(cell / grid.cols), id, layer);
        taken.push({ cell, layer });
      });
      paths.push({ path, pair });
    }
    if (!ok) {
      for (const { cell, layer } of taken) grid.vacate(cell % grid.cols, Math.floor(cell / grid.cols), layer);
      return false;
    }
    for (const { path, pair } of paths) this.emit(path, pair.prefix, options);
    return true;
  }

  /** A trace on the top layer along cells already reserved. */
  stub(cells: number[], hops: number, group?: number) {
    this.trace(cells, 0, { hops, ...(group === undefined ? {} : { group }) });
  }

  /** A bare pad (the end of a trace that reaches no part). */
  pad(cell: number) {
    const c = this.grid.center(cell);
    const size = this.grid.pitch * 0.8;
    this.pads.push({ x: c.x - size / 2, y: c.y - size / 2, w: size, h: size });
  }

  private emit(path: Path, prefix: number | undefined, options: Connect) {
    let cells = prefix === undefined ? [] : [prefix];
    let layer = 0;
    path.cells.forEach((cell, k) => {
      if (k > 0 && cell === path.cells[k - 1]) {
        this.trace(cells, layer, options);
        this.via(cell);
        cells = [cell];
        layer = path.layers[k]!;
        return;
      }
      cells.push(cell);
    });
    this.trace(cells, layer, options);
  }

  private via(cell: number) {
    const c = this.grid.center(cell);
    this.vias.set(cell, { x: c.x, y: c.y, r: this.grid.pitch * 0.38 });
  }

  private trace(cells: number[], layer: number, options: { hops: number; width?: number; group?: number }) {
    if (cells.length < 2) return;
    const points: Point[] = this.grid.polyline(cells);
    let length = 0;
    for (let i = 1; i < points.length; i++) {
      length += Math.hypot(points[i]!.x - points[i - 1]!.x, points[i]!.y - points[i - 1]!.y);
    }
    this.traces.push({
      points,
      length,
      width: options.width ?? this.lineWidth,
      hops: options.hops,
      layer: layer as Layer,
      ...(options.group === undefined ? {} : { group: options.group }),
    });
  }
}
