import type { Point, Rect } from './board-types';

/** The eight grid directions, clockwise from east (screen y points down); odd indexes are diagonal. */
export const DX = [1, 1, 0, -1, -1, -1, 0, 1];
export const DY = [0, 1, 1, 1, 0, -1, -1, -1];

const COVER = 2;
export const LAYERS = 2;

export const dirIndex = (dx: number, dy: number) => DX.findIndex((v, i) => v === dx && DY[i] === dy);

/**
 * The routing grid: one cell per trace pitch and layer. A cell is free (0), blocked (-1) or owned by a trace (its id).
 * Occupied cells also mark their surroundings as covered, which measures how full the board looks.
 */
export class Grid {
  readonly cols: number;
  readonly rows: number;
  readonly originX: number;
  readonly originY: number;
  private readonly cells: Int32Array[];
  private readonly cover: Uint8Array;
  private readonly usable: Uint8Array;
  private usableCount = 0;
  private coveredCount = 0;

  constructor(
    width: number,
    height: number,
    readonly pitch: number,
  ) {
    this.cols = Math.max(1, Math.floor(width / pitch));
    this.rows = Math.max(1, Math.floor(height / pitch));
    this.originX = (width - this.cols * pitch) / 2;
    this.originY = (height - this.rows * pitch) / 2;
    this.cells = Array.from({ length: LAYERS }, () => new Int32Array(this.cols * this.rows));
    this.cover = new Uint8Array(this.cols * this.rows);
    this.usable = new Uint8Array(this.cols * this.rows);
  }

  index(cx: number, cy: number): number {
    return cy * this.cols + cx;
  }

  inside(cx: number, cy: number): boolean {
    return cx >= 0 && cy >= 0 && cx < this.cols && cy < this.rows;
  }

  cell(index: number, layer = 0): number {
    return this.cells[layer]![index]!;
  }

  isFree(cx: number, cy: number, layer = 0): boolean {
    return this.inside(cx, cy) && this.cells[layer]![this.index(cx, cy)] === 0;
  }

  centerX(cx: number): number {
    return this.originX + (cx + 0.5) * this.pitch;
  }

  centerY(cy: number): number {
    return this.originY + (cy + 0.5) * this.pitch;
  }

  center(index: number): Point {
    return { x: this.centerX(index % this.cols), y: this.centerY(Math.floor(index / this.cols)) };
  }

  cellX(x: number): number {
    return Math.floor((x - this.originX) / this.pitch);
  }

  cellY(y: number): number {
    return Math.floor((y - this.originY) / this.pitch);
  }

  /** Blocks every free cell whose centre is inside `rect` (or, with `outside`, outside it). */
  blockRect(rect: Rect, outside = false) {
    for (let cy = 0; cy < this.rows; cy++) {
      for (let cx = 0; cx < this.cols; cx++) {
        const x = this.centerX(cx);
        const y = this.centerY(cy);
        const inside = x >= rect.x && x <= rect.x + rect.w && y >= rect.y && y <= rect.y + rect.h;
        if (inside === outside) continue;
        for (const layer of this.cells) if (layer[this.index(cx, cy)] === 0) layer[this.index(cx, cy)] = -1;
      }
    }
  }

  /** Marks the free cells under `rect` as held (no part may be placed there); returns them for `unhold`. */
  hold(rect: Rect): number[] {
    const held: number[] = [];
    for (let cy = 0; cy < this.rows; cy++) {
      for (let cx = 0; cx < this.cols; cx++) {
        const x = this.centerX(cx);
        const y = this.centerY(cy);
        const i = this.index(cx, cy);
        if (x < rect.x || x > rect.x + rect.w || y < rect.y || y > rect.y + rect.h) continue;
        if (this.cells.every((layer) => layer[i] === 0)) {
          for (const layer of this.cells) layer[i] = -2;
          held.push(i);
        }
      }
    }
    return held;
  }

  unhold(held: number[]) {
    for (const i of held) for (const layer of this.cells) layer[i] = 0;
  }

  /** Counts the cells still free as the board's usable area; call once after the keep-outs are blocked. */
  freeze() {
    this.usableCount = 0;
    const top = this.cells[0]!;
    for (let i = 0; i < top.length; i++) {
      this.usable[i] = top[i] === 0 ? 1 : 0;
      this.usableCount += this.usable[i]!;
    }
  }

  /**
   * Marks a cell as owned (id > 0) or blocked (-1) and covers its surroundings. A trace owns its cell on every layer, so
   * no other trace passes over or under it: traces meet only at pads and vias.
   */
  occupy(cx: number, cy: number, id: number, layer = 0) {
    const i = this.index(cx, cy);
    this.cells[layer]![i] = id;
    if (id > 0) for (const other of this.cells) if (other[i] === 0) other[i] = id;
    for (let dy = -COVER; dy <= COVER; dy++) {
      for (let dx = -COVER; dx <= COVER; dx++) {
        if (!this.inside(cx + dx, cy + dy)) continue;
        const i = this.index(cx + dx, cy + dy);
        if (this.cover[i]!++ === 0) this.coveredCount += this.usable[i]!;
      }
    }
  }

  /** Blocks the cell on every layer (a part, a pad or a via). */
  occupyAll(cx: number, cy: number, id: number) {
    for (let layer = 0; layer < LAYERS; layer++) this.occupy(cx, cy, id, layer);
  }

  vacate(cx: number, cy: number, layer = 0) {
    const i = this.index(cx, cy);
    const was = this.cells[layer]![i]!;
    for (const other of this.cells) if (was > 0 && other[i] === was) other[i] = 0;
    this.cells[layer]![i] = 0;
    for (let dy = -COVER; dy <= COVER; dy++) {
      for (let dx = -COVER; dx <= COVER; dx++) {
        if (!this.inside(cx + dx, cy + dy)) continue;
        const j = this.index(cx + dx, cy + dy);
        if (--this.cover[j]! === 0) this.coveredCount -= this.usable[j]!;
      }
    }
  }

  /** The share of usable cells in the cell rectangle that have something within two cells (1 when none are usable). */
  coverageIn(x0: number, y0: number, x1: number, y1: number): number {
    let usable = 0;
    let covered = 0;
    for (let cy = Math.max(0, y0); cy < Math.min(this.rows, y1); cy++) {
      for (let cx = Math.max(0, x0); cx < Math.min(this.cols, x1); cx++) {
        const i = this.index(cx, cy);
        if (!this.usable[i]) continue;
        usable++;
        if (this.cover[i]) covered++;
      }
    }
    return usable < 8 ? 1 : covered / usable;
  }

  /** True when a free, usable cell has nothing within two cells. */
  isBare(cx: number, cy: number): boolean {
    const i = this.index(cx, cy);
    return this.usable[i] === 1 && this.cover[i] === 0 && this.cells[0]![i] === 0;
  }

  /** The share of usable cells that have something within two cells. */
  coverage(): number {
    return this.usableCount === 0 ? 1 : this.coveredCount / this.usableCount;
  }

  /** A diagonal step may not cut between two occupied cells (the traces there would cross it). */
  diagonalBlocked(cx: number, cy: number, dir: number, layer = 0): boolean {
    const a = this.cells[layer]![this.index(cx + DX[dir]!, cy)]!;
    const b = this.cells[layer]![this.index(cx, cy + DY[dir]!)]!;
    return (a > 0 && b > 0) || a < 0 || b < 0;
  }

  /** The corner points of a path of cells, with collinear cells dropped. */
  polyline(path: number[]): Point[] {
    const points: Point[] = [];
    for (let i = 0; i < path.length; i++) {
      const last = i === path.length - 1;
      if (i > 0 && !last) {
        const dx1 = (path[i]! % this.cols) - (path[i - 1]! % this.cols);
        const dy1 = Math.floor(path[i]! / this.cols) - Math.floor(path[i - 1]! / this.cols);
        const dx2 = (path[i + 1]! % this.cols) - (path[i]! % this.cols);
        const dy2 = Math.floor(path[i + 1]! / this.cols) - Math.floor(path[i]! / this.cols);
        if (dx1 === dx2 && dy1 === dy2) continue;
      }
      points.push(this.center(path[i]!));
    }
    return points;
  }
}
