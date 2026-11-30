import type { Copper } from './board-copper';
import { dirIndex } from './board-grid';
import { uncrossed } from './board-links';
import { isOpen, type PartState, type Terminal } from './board-parts';
import type { Chip, Point } from './board-types';

const HALF = 183;
const LEAD = 4;
const PIN_ENDS = [200, 256, 312];

type Pin = { tip: Point; dx: number; dy: number };
type Stub = { id: number; first: number; second: number; offset: number; cells: number[] };

/** The twelve pins of the main chip: three on each side. */
function chipPins(chip: Chip): Pin[] {
  const half = HALF * chip.scale;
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
  return pins;
}

/**
 * Buses of two to four parallel traces fan out of each pin of the main chip to a facing side of a satellite
 * part (hops 1). A bus that reaches no part ends on bare pads. `reach` records the part a bus arrived at.
 */
export function routeBuses(
  copper: Copper,
  chip: Chip,
  states: PartState[],
  reach: (state: PartState, hops: number) => void,
) {
  const { grid, random } = copper;
  const pitch = grid.pitch;
  const pins = chipPins(chip);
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
      if (!grid.isFree(ax, ay) || !grid.isFree(ax + pin.dx, ay + pin.dy)) continue;
      const id = copper.newId();
      grid.occupy(ax, ay, id);
      const cells = [grid.index(ax, ay)];
      let k = 1;
      // A straight lead keeps the front of the pin clear of the other buses.
      for (; k <= LEAD && grid.isFree(ax + pin.dx * k, ay + pin.dy * k); k++) {
        grid.occupy(ax + pin.dx * k, ay + pin.dy * k, id);
        cells.push(grid.index(ax + pin.dx * k, ay + pin.dy * k));
      }
      stubs.push({
        id,
        first: grid.index(ax, ay),
        second: grid.index(ax + pin.dx * (k - 1), ay + pin.dy * (k - 1)),
        offset,
        cells,
      });
    }
    return stubs;
  });

  const chipCenter = { x: chip.x, y: chip.y };
  type Choice = { state: PartState; window: Terminal[]; cost: number };
  /** The windows a bus could end on, nearest first (`jitter` adds the randomness that varies boards). */
  const gather = (pinIndex: number, jitter: boolean, relaxed = false): Choice[] => {
    const pin = pins[pinIndex]!;
    const stubs = buses[pinIndex]!;
    const lead = grid.center(stubs[0]!.second);
    const choices: Choice[] = [];
    for (const state of states) {
      if (state.part.kind === 'array' || (!relaxed && state.hops !== undefined && state.hops > 1)) continue;
      const center = { x: grid.originX + state.cx * pitch, y: grid.originY + state.cy * pitch };
      const distance = Math.hypot(center.x - lead.x, center.y - lead.y);
      // An outer pin's bus stays on its own side, so it does not cut across the buses of the pins beside it.
      const along = pin.dx !== 0 ? pin.tip.y - chip.y : pin.tip.x - chip.x;
      const lateral = pin.dx !== 0 ? center.y - chip.y : center.x - chip.x;
      if (!relaxed && Math.abs(along) > 1 && Math.sign(lateral) !== Math.sign(along)) continue;
      if (!relaxed && (center.x - pin.tip.x) * pin.dx + (center.y - pin.tip.y) * pin.dy <= 0) continue;
      for (const side of state.sides) {
        const t0 = side[0]!;
        const facing = (chipCenter.x - center.x) * t0.dx + (chipCenter.y - center.y) * t0.dy;
        if (!relaxed && facing <= 0) continue;
        for (let s = 0; s + stubs.length <= side.length; s++) {
          const window = side.slice(s, s + stubs.length);
          const mid = window[Math.floor(window.length / 2)]!;
          // The side must face the pin: a goal on its far side would need a long way round.
          if (!relaxed && (lead.x - grid.centerX(mid.cx)) * t0.dx + (lead.y - grid.centerY(mid.cy)) * t0.dy <= pitch) {
            continue;
          }
          if (window.every((t) => !t.used && isOpen(grid, t))) {
            choices.push({ state, window, cost: distance * (jitter ? 0.5 + random.next() : 1) });
          }
        }
      }
    }
    return choices.sort((a, b) => a.cost - b.cost);
  };
  /** Routes the whole bus to the best window of `choices`; false when none of the nearest parts can be reached. */
  const attempt = (pinIndex: number, choices: Choice[], maxParts: number, limit: number): boolean => {
    const pin = pins[pinIndex]!;
    const stubs = buses[pinIndex]!;
    const force = dirIndex(pin.dx, pin.dy);
    const noise = copper.noiseField(0);
    const tried = new Set<PartState>();
    let tries = 0;
    for (const choice of choices) {
      if (tried.has(choice.state)) continue;
      tried.add(choice.state);
      if (++tries > maxParts) break;
      const starts = stubs.map((stub) => grid.center(stub.second));
      const goals = choice.window.map((t) => ({ x: grid.centerX(t.cx), y: grid.centerY(t.cy), t }));
      const window = uncrossed(starts, goals).map((g) => g.t);
      const pairs = stubs.map((stub, j) => ({
        from: stub.second,
        force,
        goal: grid.index(window[j]!.cx, window[j]!.cy),
        id: stub.id,
        prefix: stub.first,
      }));
      if (!copper.connect(pairs, { hops: 1, group: pinIndex, noise, limit, weight: 5, viaCost: 40, against: 3 }))
        continue;
      for (const t of window) t.used = true;
      reach(choice.state, 1);
      return true;
    }
    return false;
  };
  /** Every bus ends on a part: first the nearest part in its direction, then any part, then a thinner bus. */
  const route = (pinIndexes: number[]) => {
    let pending = pinIndexes.filter((i) => buses[i]!.length > 0);
    // Buses that found a part in their own direction go first; the others then route around them.
    pending = pending.filter((i) => !attempt(i, gather(i, true), 3, 3000));
    pending = pending.filter((i) => !attempt(i, gather(i, false, true), 2, 2000));
    for (const i of pending) {
      const stubs = buses[i]!;
      while (stubs.length > 0) {
        const last = stubs.length === 1;
        if (
          attempt(i, gather(i, true), last ? 6 : 3, last ? 8000 : 2000) ||
          attempt(i, gather(i, false, true), last ? 6 : 2, last ? 8000 : 2000)
        )
          break;
        const dropped = stubs.pop()!;
        for (const cell of dropped.cells) grid.vacate(cell % grid.cols, Math.floor(cell / grid.cols));
      }
    }
  };
  // The bus with the nearest target goes first: it turns inside the others instead of cutting across their fronts.
  const nearest = (i: number) => (buses[i]!.length === 0 ? Infinity : (gather(i, false)[0]?.cost ?? Infinity));
  route(
    pins
      .map((_, i) => ({ i, d: nearest(i) }))
      .sort((a, b) => a.d - b.d)
      .map(({ i }) => i),
  );
}
