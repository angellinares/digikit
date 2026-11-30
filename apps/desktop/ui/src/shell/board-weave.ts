import type { Copper } from './board-copper';
import { dirIndex } from './board-grid';
import { cellOf, linkParts } from './board-links';
import { isOpen, type PartState } from './board-parts';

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

/** Adds nets between nearby parts until the board is about `target` covered (or attempts run out). */
export function addNets(copper: Copper, states: PartState[], target: number) {
  const { grid, random } = copper;
  for (let attempt = 0; attempt < 60 && grid.coverage() < target && states.length > 1; attempt++) {
    const a = states[random.int(0, states.length - 1)]!;
    const near = others(states, a).slice(0, 4);
    const b = near[random.int(0, near.length - 1)]!;
    linkParts(copper, a, b, random.int(1, 3), Math.min(a.hops ?? 3, b.hops ?? 3) + 1);
  }
}
