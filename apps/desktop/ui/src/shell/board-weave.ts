import type { Copper } from './board-copper';
import { dirIndex } from './board-grid';
import { cellOf, linkParts } from './board-links';
import { isOpen, placeIn, type PartState, type PlaceKind, type Refs } from './board-parts';

const distance = (a: PartState, b: PartState) => Math.hypot(a.cx - b.cx, a.cy - b.cy);
const others = (states: PartState[], from: PartState) =>
  states.filter((s) => s !== from).sort((a, b) => distance(from, a) - distance(from, b));

/**
 * Chip to chip and connector to chip nets, spreading out from the parts the buses reached: each part links to
 * its nearest unreached neighbour and sometimes to one more. Parts nothing reached get a hop count of 3.
 */
export function linkAll(copper: Copper, states: PartState[], reach: (state: PartState, hops: number) => void) {
  const { random } = copper;
  const queue = states.filter((s) => s.hops !== undefined).sort((a, b) => a.hops! - b.hops!);
  const visit = (parent: PartState, near: PartState[]) => {
    for (const other of near.slice(0, 6)) {
      if (other.hops !== undefined) continue;
      if (linkParts(copper, parent, other, random.int(2, 4), parent.hops! + 1)) {
        reach(other, parent.hops! + 1);
        queue.push(other);
        return;
      }
    }
  };
  for (let i = 0; i < queue.length; i++) {
    const parent = queue[i]!;
    const near = others(states, parent);
    visit(parent, near);
    for (const other of near.slice(0, 4)) {
      if (other.hops !== undefined && random.chance(0.45)) {
        if (linkParts(copper, parent, other, random.int(2, 3), Math.min(parent.hops!, other.hops) + 1)) break;
      }
    }
  }
  for (const state of states) {
    if (state.hops !== undefined) continue;
    const anchored = others(states, state).filter((s) => s.hops !== undefined);
    for (const other of anchored.slice(0, 3)) {
      if (linkParts(copper, other, state, random.int(1, 3), other.hops! + 1)) {
        reach(state, other.hops! + 1);
        break;
      }
    }
    reach(state, 3);
  }
}

/** Two or three thick power traces from connector pins toward the nearest chips. */
export function powerRails(copper: Copper, states: PartState[]) {
  const { grid, random } = copper;
  const chips = states.filter((s) => s.part.kind === 'chip');
  let made = 0;
  for (const connector of random.shuffle(states.filter((s) => s.part.kind === 'connector'))) {
    for (let n = 0; n < 2 && made < 3; n++) {
      const free = connector.sides.flat().filter((t) => !t.used && isOpen(grid, t));
      if (free.length === 0) break;
      const pin = free[random.int(0, free.length - 1)]!;
      const target = [...chips].sort((a, b) => distance(connector, a) - distance(connector, b)).slice(0, 3);
      let done = false;
      for (const chip of target) {
        const cands = chip.sides
          .flat()

          .filter(
            (t) => !t.used && isOpen(grid, t) && (connector.cx - chip.cx) * t.dx + (connector.cy - chip.cy) * t.dy > 0,
          )
          .sort((a, b) => Math.hypot(a.cx - pin.cx, a.cy - pin.cy) - Math.hypot(b.cx - pin.cx, b.cy - pin.cy));
        for (const goal of cands.slice(0, 2)) {
          const hops = Math.min(chip.hops ?? 3, connector.hops ?? 3) + 1;
          const ok = copper.connect(
            [{ from: cellOf(copper, pin), force: dirIndex(pin.dx, pin.dy), goal: grid.index(goal.cx, goal.cy) }],
            { hops, width: copper.lineWidth * 2.5, turnCost: 6, viaCost: 30, limit: 6000 },
          );
          if (ok) {
            pin.used = true;
            goal.used = true;
            made++;
            done = true;
            break;
          }
        }
        if (done) break;
      }
    }
  }
}

const SECTOR_COLS = 6;
const SECTOR_ROWS = 4;

/**
 * Fills the board to about `target` coverage, evenly: the least covered region gets a filler part (a small chip,
 * a resistor array, or a passive between two neighbours) wired to its nearest parts; when nothing fits there,
 * a long bus joins two distant parts instead. `states` grows with the fillers.
 */
export function fillBoard(copper: Copper, refs: Refs, states: PartState[], target: number) {
  const { grid, random } = copper;
  const regions = Array.from({ length: SECTOR_COLS * SECTOR_ROWS }, (_, i) => ({
    x0: Math.floor(((i % SECTOR_COLS) * grid.cols) / SECTOR_COLS),
    y0: Math.floor((Math.floor(i / SECTOR_COLS) * grid.rows) / SECTOR_ROWS),
    x1: Math.floor((((i % SECTOR_COLS) + 1) * grid.cols) / SECTOR_COLS),
    y1: Math.floor(((Math.floor(i / SECTOR_COLS) + 1) * grid.rows) / SECTOR_ROWS),
    fails: 0,
  }));
  const hopsOf = (a: PartState) => a.hops ?? 3;
  const wire = (from: PartState, count: number) => {
    let made = 0;
    for (const other of others(states, from).slice(0, 5)) {
      if (made >= 2) break;
      if (other === from) continue;
      if (linkParts(copper, from, other, count, Math.min(hopsOf(from), hopsOf(other)) + 1)) {
        from.hops = Math.min(from.hops ?? 99, hopsOf(other) + 1);
        made++;
      }
    }
    return made;
  };
  for (let iteration = 0; iteration < 120; iteration++) {
    let worst: (typeof regions)[number] | undefined;
    let worstCover = target;
    for (const region of regions) {
      if (region.fails >= 3) continue;
      const c = grid.coverageIn(region.x0, region.y0, region.x1, region.y1);
      if (c < worstCover) {
        worst = region;
        worstCover = c;
      }
    }
    if (!worst) break;
    // A bare spot in the region: the filler goes there.
    let spot: { cx: number; cy: number } | undefined;
    for (let k = 0; k < 40 && !spot; k++) {
      const cx = random.int(worst.x0, Math.max(worst.x0, worst.x1 - 1));
      const cy = random.int(worst.y0, Math.max(worst.y0, worst.y1 - 1));
      if (grid.inside(cx, cy) && grid.isBare(cx, cy)) spot = { cx, cy };
    }
    if (!spot) {
      worst.fails++;
      continue;
    }
    const kind = random.pick<PlaceKind>(['chip', 'chip', 'array', 'passive']);
    const bounds = { x0: spot.cx - 5, y0: spot.cy - 4, x1: spot.cx + 6, y1: spot.cy + 5 };
    const filler = placeIn(grid, random, refs, kind, bounds, true);
    if (filler && wire(filler, random.int(2, 6)) > 0) {
      states.push(filler);
      continue;
    }
    if (filler) states.push(filler);
    // Nothing fits (or nothing reached): a long bus between two distant parts crosses the region.
    const pool = states.filter((s) => s.part.kind !== 'resistor' && s.part.kind !== 'capacitor');
    const a = pool[random.int(0, pool.length - 1)];
    const far = a && others(pool, a).slice(-4);
    const b = far && far[random.int(0, far.length - 1)];
    if (!a || !b || !linkParts(copper, a, b, random.int(3, 5), Math.min(hopsOf(a), hopsOf(b)) + 1)) worst.fails++;
  }
}
