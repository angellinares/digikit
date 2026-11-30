import { Router } from './board-astar';
import { DX, DY, Grid } from './board-grid';
import { placeParts, type PartState, type Terminal } from './board-parts';
import { Random } from './board-random';
import type { Board, BoardOptions, Chip, Point, Rect, Trace, Via } from './board-types';

const HALF = 183;
const PIN_ENDS = [200, 256, 312];
const TARGET_COVERAGE = 0.92;
const FILL_ATTEMPTS = 4000;

type Node = {
  cx: number;
  cy: number;
  hops: number;
  force: number;
  group?: number;
  fails: number;
  owner?: PartState;
  terminal?: Terminal;
};
type Stub = { id: number; first: number; second: number; offset: number };
type Pin = { tip: Point; dx: number; dy: number };

const dirOf = (dx: number, dy: number) =>
  dx === 0 && dy === 0 ? -1 : DX.findIndex((v, i) => v === dx && DY[i] === dy);

/** The default routing pitch (css px) for a board of this size. */
export const boardPitch = (width: number, height: number) => Math.max(6, Math.round(Math.min(width, height) / 87));

/**
 * A routed PCB: buses of parallel traces fan out of the main chip's twelve pins to satellite parts, then short
 * traces between vias and pads fill the free area. Pure and seeded: the same inputs give the same board.
 */
export function board(width: number, height: number, chip: Chip, options: BoardOptions): Board {
  const random = new Random(options.seed);
  const pitch = boardPitch(width, height);
  const grid = new Grid(width, height, pitch);
  grid.blockRect({ x: 12, y: 12, w: width - 24, h: height - 24 }, true);
  for (const rect of options.keepOut) grid.blockRect(rect);
  const half = HALF * chip.scale;
  grid.blockRect({ x: chip.x - half, y: chip.y - half, w: 2 * half, h: 2 * half });
  grid.freeze();
  const router = new Router(grid);

  const traces: Trace[] = [];
  const vias = new Map<number, Via>();
  const pads: Rect[] = [];
  const nodes: Node[] = [];
  const lineWidth = Math.max(1.2, pitch * 0.22);
  let nextId = 1;

  const lengthOf = (points: Point[]) => {
    let length = 0;
    for (let i = 1; i < points.length; i++)
      length += Math.hypot(points[i]!.x - points[i - 1]!.x, points[i]!.y - points[i - 1]!.y);
    return length;
  };
  const addTrace = (cells: number[], hops: number, width: number, group?: number) => {
    const points = grid.polyline(cells);
    traces.push({ points, length: lengthOf(points), width, hops, ...(group === undefined ? {} : { group }) });
  };
  const addVia = (index: number, hops: number, group?: number) => {
    if (vias.has(index)) return;
    const c = grid.center(index);
    vias.set(index, { x: c.x, y: c.y, r: pitch * 0.38 });
    nodes.push({
      cx: index % grid.cols,
      cy: Math.floor(index / grid.cols),
      hops,
      force: -1,
      fails: 0,
      ...(group === undefined ? {} : { group }),
    });
  };
  const claim = (cells: number[], id: number) => {
    const taken: number[] = [];
    for (const index of cells) {
      if (grid.cell(index) === 0) {
        grid.occupy(index % grid.cols, Math.floor(index / grid.cols), id);
        taken.push(index);
      }
    }
    return taken;
  };
  const release = (taken: number[]) => {
    for (const index of taken) grid.vacate(index % grid.cols, Math.floor(index / grid.cols));
  };
  const connect = (state: PartState, hops: number) => {
    state.hops = Math.min(state.hops ?? hops, hops);
    for (const side of state.sides) {
      for (const terminal of side) {
        if (terminal.used) continue;
        const node: Node = {
          cx: terminal.cx,
          cy: terminal.cy,
          hops: hops + 1,
          force: dirOf(terminal.dx, terminal.dy),
          fails: 0,
          owner: state,
          terminal,
        };
        nodes.push(node);
      }
    }
  };

  // Satellite parts first, so buses can aim at them.
  const area = (grid.cols * grid.rows) / 4000;
  const states = placeParts(grid, random, random.int(7, 10), Math.round(random.int(8, 14) * Math.max(0.6, area)));

  for (const state of states) {
    for (const terminal of state.sides.flat()) {
      if (!terminal.via) continue;
      const index = grid.index(terminal.cx, terminal.cy);
      const c = grid.center(index);
      vias.set(index, { x: c.x, y: c.y, r: pitch * 0.38 });
    }
  }

  // The pins of the main chip, and one stub (two straight cells) per trace of each pin's bus.
  const pins: Pin[] = [];
  for (const side of ['left', 'right', 'top', 'bottom'] as const) {
    for (const end of PIN_ENDS) {
      const along = (end - 256) * chip.scale;
      if (side === 'left') pins.push({ tip: { x: chip.x - half, y: chip.y + along }, dx: -1, dy: 0 });
      if (side === 'right') pins.push({ tip: { x: chip.x + half, y: chip.y + along }, dx: 1, dy: 0 });
      if (side === 'top') pins.push({ tip: { x: chip.x + along, y: chip.y - half }, dx: 0, dy: -1 });
      if (side === 'bottom') pins.push({ tip: { x: chip.x + along, y: chip.y + half }, dx: 0, dy: 1 });
    }
  }
  const spacing = (56 * chip.scale) / pitch;
  const offsets: Record<number, number[]> = { 2: [0, 1], 3: [-1, 0, 1], 4: [-1, 0, 1, 2] };
  const buses: Stub[][] = pins.map((pin) => {
    const n = Math.max(2, random.int(2, Math.min(4, Math.floor(spacing))));
    const horizontal = pin.dx !== 0;
    let cx = grid.cellX(pin.tip.x - pin.dx * 0.01);
    let cy = grid.cellY(pin.tip.y - pin.dy * 0.01);
    for (
      let k = 0;
      k < 3 && !grid.isFree(cx, cy) && !(horizontal ? grid.isFree(cx, cy - 1) : grid.isFree(cx - 1, cy));
      k++
    ) {
      cx += pin.dx;
      cy += pin.dy;
    }
    const stubs: Stub[] = [];
    for (const offset of offsets[n]!) {
      const ax = horizontal ? cx : cx + offset;
      const ay = horizontal ? cy + offset : cy;
      const bx = ax + pin.dx;
      const by = ay + pin.dy;
      if (!grid.isFree(ax, ay) || !grid.isFree(bx, by)) continue;
      const id = nextId++;
      grid.occupy(ax, ay, id);
      grid.occupy(bx, by, id);
      stubs.push({ id, first: grid.index(ax, ay), second: grid.index(bx, by), offset });
    }
    return stubs;
  });

  const noiseFor = () => {
    const block = 5;
    const w = Math.ceil(grid.cols / block);
    const field = Array.from({ length: w * Math.ceil(grid.rows / block) }, () => random.next() * 1.1);
    return (cx: number, cy: number) => field[Math.floor(cy / block) * w + Math.floor(cx / block)]!;
  };

  /** The window in the order whose first and last traces do not cross on the way to their pads. */
  const uncrossed = (stubs: Stub[], window: Terminal[]) => {
    const a = grid.center(stubs[0]!.second);
    const b = grid.center(stubs[stubs.length - 1]!.second);
    const ga = { x: grid.centerX(window[0]!.cx), y: grid.centerY(window[0]!.cy) };
    const last = window[window.length - 1]!;
    const gb = { x: grid.centerX(last.cx), y: grid.centerY(last.cy) };
    const side = (p: Point, q: Point, r: Point) => Math.sign((q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x));
    const crossing = side(a, ga, b) !== side(a, ga, gb) && side(b, gb, a) !== side(b, gb, ga);
    return crossing ? [...window].reverse() : window;
  };
  const chipCenter = { x: chip.x, y: chip.y };
  const busRoute = (pinIndex: number) => {
    const pin = pins[pinIndex]!;
    const stubs = buses[pinIndex]!;
    if (stubs.length === 0) return;
    const horizontal = pin.dx !== 0;
    const force = dirOf(pin.dx, pin.dy);
    const noise = noiseFor();
    const lead = grid.center(stubs[0]!.second);
    type Choice = { state: PartState; window: Terminal[]; cost: number };
    const choices: Choice[] = [];
    for (const state of states) {
      if (!state.part || state.part.kind === 'resistor' || (state.hops !== undefined && state.hops > 1)) continue;
      const center = { x: grid.originX + state.cx * pitch, y: grid.originY + state.cy * pitch };
      const distance = Math.hypot(center.x - lead.x, center.y - lead.y);
      if ((center.x - pin.tip.x) * pin.dx + (center.y - pin.tip.y) * pin.dy <= 0) continue;
      for (const side of state.sides) {
        const t0 = side[0]!;
        const facing = (chipCenter.x - center.x) * t0.dx + (chipCenter.y - center.y) * t0.dy;
        if (facing <= 0) continue;
        for (let s = 0; s + stubs.length <= side.length; s++) {
          const window = side.slice(s, s + stubs.length);
          if (window.every((t) => !t.used)) choices.push({ state, window, cost: distance * (0.5 + random.next()) });
        }
      }
    }
    choices.sort((a, b) => a.cost - b.cost);
    const tried = new Set<PartState>();
    for (const choice of choices) {
      if (tried.has(choice.state) && tried.size >= 4) continue;
      tried.add(choice.state);
      if (tried.size > 5) break;
      for (const window of [uncrossed(stubs, choice.window)]) {
        const taken: number[] = [];
        const done: number[][] = [];
        let ok = true;
        for (let j = 0; j < stubs.length && ok; j++) {
          const goal = grid.index(window[j]!.cx, window[j]!.cy);
          const path = router.route(stubs[j]!.second, force, goal, { noise, limit: 3500, weight: 2 });
          if (!path) {
            ok = false;
            break;
          }
          taken.push(...claim(path, stubs[j]!.id));
          done.push(path);
        }
        if (!ok) {
          release(taken);
          continue;
        }
        stubs.forEach((stub, j) => {
          addTrace([stub.first, ...done[j]!], 1, lineWidth, pinIndex);
          window[j]!.used = true;
        });
        connect(choice.state, 1);
        return;
      }
    }
    // No part reachable: run the bus to a free spot and end each trace in a via.
    for (let attempt = 0; attempt < 4; attempt++) {
      const gx = random.int(2, grid.cols - 3);
      const gy = random.int(2, grid.rows - 3);
      if (Math.hypot(gx - lead.x / pitch, gy - lead.y / pitch) < 12) continue;
      const taken: number[] = [];
      const done: number[][] = [];
      let ok = true;
      for (let j = 0; j < stubs.length && ok; j++) {
        const x = horizontal ? gx : gx + stubs[j]!.offset;
        const y = horizontal ? gy + stubs[j]!.offset : gy;
        if (!grid.isFree(x, y)) {
          ok = false;
          break;
        }
        const path = router.route(stubs[j]!.second, force, grid.index(x, y), { noise, limit: 3500, weight: 2 });
        if (!path) {
          ok = false;
          break;
        }
        taken.push(...claim(path, stubs[j]!.id));
        done.push(path);
      }
      if (!ok) {
        release(taken);
        continue;
      }
      stubs.forEach((stub, j) => {
        addTrace([stub.first, ...done[j]!], 1, lineWidth, pinIndex);
        addVia(done[j]![done[j]!.length - 1]!, 1, pinIndex);
      });
      return;
    }
    for (const stub of stubs) {
      addTrace([stub.first, stub.second], 1, lineWidth, pinIndex);
      addVia(stub.second, 1, pinIndex);
    }
  };
  random.shuffle(pins.map((_, i) => i)).forEach(busRoute);

  // Parts no bus reached: connect a few of their pads to the nearest known node.
  const connectIsland = (state: PartState) => {
    const flat = state.sides.flat();
    let targets: Terminal[];
    if (state.part?.kind === 'resistor') targets = flat;
    else if (!state.part) targets = [flat[0]!];
    else {
      const side = random.pick(state.sides);
      const count = Math.min(side.length, random.int(2, 3));
      const start = random.int(0, side.length - count);
      targets = side.slice(start, start + count);
    }
    let reached: number | undefined;
    for (const terminal of targets) {
      const center = { x: grid.centerX(terminal.cx), y: grid.centerY(terminal.cy) };
      const sources = nodes
        .filter((n) => n.owner !== state && !n.terminal?.used)
        .map((n) => ({ n, d: Math.hypot(grid.centerX(n.cx) - center.x, grid.centerY(n.cy) - center.y) }))
        .sort((a, b) => a.d - b.d)
        .slice(0, 2);
      for (const { n } of sources) {
        const id = nextId;
        const from = grid.index(n.cx, n.cy);
        const goal = grid.index(terminal.cx, terminal.cy);
        const path = router.route(from, n.force, goal, { limit: 1500, weight: 2 });
        if (!path) continue;
        nextId++;
        claim(path, id);
        addTrace(path, n.hops + 1, lineWidth * 0.9, n.group);
        terminal.used = true;
        if (n.terminal) n.terminal.used = true;
        reached = Math.min(reached ?? n.hops + 1, n.hops + 1);
        break;
      }
    }
    connect(state, reached ?? 3);
  };
  for (const state of states) if (state.hops === undefined) connectIsland(state);
  // A few thick power rails along the window margin.
  const rails = random.int(2, 3);
  random
    .shuffle([0, 1, 2, 3])
    .slice(0, rails)
    .forEach((side) => {
      const horizontal = side >= 2;
      const length = horizontal ? grid.cols : grid.rows;
      const lane = side % 2 === 0 ? 1 : (horizontal ? grid.rows : grid.cols) - 2;
      const a = Math.floor(length * (0.12 + random.next() * 0.2));
      const b = Math.floor(length * (0.62 + random.next() * 0.28));
      const jog = random.int(-2, 2) * (side % 2 === 0 ? -1 : 1);
      const from = horizontal ? [a, lane] : [lane, a];
      const to = horizontal ? [b, lane + jog] : [lane + jog, b];
      if (!grid.isFree(from[0]!, from[1]!) || !grid.isFree(to[0]!, to[1]!)) return;
      const path = router.route(grid.index(from[0]!, from[1]!), -1, grid.index(to[0]!, to[1]!), { turnCost: 6 });
      if (!path) return;
      const id = nextId++;
      claim(path, id);
      addTrace(path, 4, lineWidth * 2);
      addVia(path[0]!, 4);
      addVia(path[path.length - 1]!, 4);
    });
  // Fill: short random walks of 45-degree-chamfered segments from existing vias and free pads.
  const uncoveredAt = (node: Node, dir: number) =>
    grid.uncoveredNear(node.cx + DX[dir]! * 5, node.cy + DY[dir]! * 5, 3) + random.next() * 2;
  const walk = (node: Node): boolean => {
    let dir = node.force;
    if (dir < 0) {
      let best = -1;
      let bestScore = -1;
      for (let k = 0; k < 3; k++) {
        const d = random.int(0, 7);
        if (!grid.isFree(node.cx + DX[d]!, node.cy + DY[d]!)) continue;
        const score = uncoveredAt(node, d);
        if (score > bestScore) {
          best = d;
          bestScore = score;
        }
      }
      if (best < 0) return false;
      dir = best;
    }
    const id = nextId;
    const cells = [grid.index(node.cx, node.cy)];
    const taken: number[] = [];
    let cx = node.cx;
    let cy = node.cy;
    let stopped = false;
    const segments = random.int(2, 6);
    for (let s = 0; s < segments && !stopped; s++) {
      const length = dir & 1 ? random.int(1, 4) : random.int(2, 7);
      for (let k = 0; k < length; k++) {
        const nx = cx + DX[dir]!;
        const ny = cy + DY[dir]!;
        if (!grid.isFree(nx, ny) || (dir & 1 && grid.diagonalBlocked(cx, cy, dir))) {
          stopped = true;
          break;
        }
        grid.occupy(nx, ny, id);
        taken.push(grid.index(nx, ny));
        cells.push(grid.index(nx, ny));
        cx = nx;
        cy = ny;
      }
      dir = (dir + (random.chance(0.5) ? 1 : 7)) & 7;
    }
    if (cells.length < 3) {
      release(taken);
      return false;
    }
    nextId++;
    addTrace(cells, node.hops + 1, lineWidth * 0.85, node.group);
    if (node.terminal) node.terminal.used = true;
    const last = cells[cells.length - 1]!;
    if (random.chance(0.8)) addVia(last, node.hops + 1, node.group);
    else {
      const c = grid.center(last);
      const size = pitch * 0.8;
      pads.push({ x: c.x - size / 2, y: c.y - size / 2, w: size, h: size });
    }
    return true;
  };
  for (let attempt = 0; attempt < FILL_ATTEMPTS && grid.coverage() < TARGET_COVERAGE; attempt++) {
    let pick: Node | undefined;
    let pickScore = -1;
    for (let k = 0; k < 5 && nodes.length > 0; k++) {
      const i = random.int(0, nodes.length - 1);
      const node = nodes[i]!;
      if (node.terminal?.used) {
        nodes.splice(i, 1);
        k--;
        continue;
      }
      const score = grid.uncoveredNear(node.cx, node.cy, 4);
      if (score > pickScore) {
        pick = node;
        pickScore = score;
      }
    }
    if (!pick) {
      if (nodes.length === 0) break;
      continue;
    }
    if (!walk(pick) && ++pick.fails >= 5) nodes.splice(nodes.indexOf(pick), 1);
  }
  return {
    traces,
    vias: [...vias.values()],
    pads,
    parts: states.flatMap((state) => (state.part ? [state.part] : [])),
    pitch,
    origin: { x: grid.originX, y: grid.originY },
  };
}
