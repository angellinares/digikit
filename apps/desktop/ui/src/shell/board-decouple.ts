import type { Grid } from './board-grid';
import { padRect, type PartState, type Refs, type Terminal } from './board-parts';
import type { Random } from './board-random';
import type { Part } from './board-types';

/** A capacitor or resistor placed right at a chip pin: a straight stub from the pin, and a far pad. */
export type Decoupler = { chip: PartState; pin: Terminal; stub: number[]; id: number; outer: Terminal; part: Part };

/**
 * Puts passives in line with the end pins of chip sides: pin, one stub cell, pad, body, pad. Their cells are
 * reserved now; the stub traces are drawn once the nets are routed and the hops are known.
 */
export function placeDecoupling(
  grid: Grid,
  random: Random,
  refs: Refs,
  chips: PartState[],
  newId: () => number,
): Decoupler[] {
  const out: Decoupler[] = [];
  const p = grid.pitch;
  for (const chip of chips) {
    if (chip.part.kind !== 'chip') continue;
    for (const side of chip.sides) {
      if (side.length < 4) continue;
      for (const pin of [side[0]!, side[side.length - 1]!]) {
        if (pin.used || !random.chance(0.7)) continue;
        const at = (k: number) => ({ cx: pin.cx + pin.dx * k, cy: pin.cy + pin.dy * k });
        if (![1, 2, 3, 4].every((k) => grid.isFree(at(k).cx, at(k).cy))) continue;
        const id = newId();
        grid.occupy(at(1).cx, at(1).cy, id);
        for (const k of [2, 3, 4]) grid.occupyAll(at(k).cx, at(k).cy, -1);
        const horizontal = pin.dx !== 0;
        const kind = random.chance(0.7) ? 'capacitor' : 'resistor';
        const body = at(3);
        const w = horizontal ? 1.5 * p : 0.8 * p;
        const h = horizontal ? 0.8 * p : 1.5 * p;
        const pads = [at(2), at(4)].map((c) => padRect(grid, c.cx, c.cy, !horizontal, 0.75 * p, 0.5 * p));
        const part: Part = {
          kind,
          ref: refs.next(kind),
          outline: { x: grid.centerX(body.cx) - w / 2, y: grid.centerY(body.cy) - h / 2, w, h },
          pads,
        };
        pin.used = true;
        out.push({
          chip,
          pin,
          stub: [pin, at(1), at(2)].map((c) => grid.index(c.cx, c.cy)),
          id,
          outer: { cx: at(4).cx, cy: at(4).cy, dx: pin.dx, dy: pin.dy, used: false },
          part,
        });
      }
    }
  }
  return out;
}
