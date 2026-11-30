import { Copper } from './board-copper';
import { routeBuses } from './board-bus';
import { placeDecoupling } from './board-decouple';
import { holeClearance, mountingHoles, silkscreen } from './board-details';
import { Grid } from './board-grid';
import { pairOf } from './board-links';
import { placeSectors, Refs, type PartState } from './board-parts';
import { Random } from './board-random';
import type { Board, BoardOptions, Chip } from './board-types';
import { fillBoard, linkAll, powerRails } from './board-weave';

const HALF = 183;
const TARGET_COVERAGE = 0.76;
const MAX_LABELS = 34;

/** The default routing pitch (css px) for a board of this size. */
export const boardPitch = (width: number, height: number) => Math.max(6, Math.round(Math.min(width, height) / 87));

/**
 * A routed two-layer PCB: buses of parallel traces fan out of the main chip's twelve pins to satellite parts,
 * which are wired to each other, to decoupling passives at their pins and to power connectors. Traces meet
 * only at pads and vias. Pure and seeded: the same inputs give the same board.
 */
export function board(width: number, height: number, chip: Chip, options: BoardOptions): Board {
  const random = new Random(options.seed);
  const pitch = boardPitch(width, height);
  const grid = new Grid(width, height, pitch);
  grid.blockRect({ x: 14, y: 14, w: width - 28, h: height - 28 }, true);
  for (const rect of options.keepOut) grid.blockRect(rect);
  const holes = mountingHoles(width, height, pitch, random);
  for (const hole of holes) grid.blockRect(holeClearance(hole, pitch));
  const half = HALF * chip.scale;
  grid.blockRect({ x: chip.x - half, y: chip.y - half, w: 2 * half, h: 2 * half });
  grid.freeze();
  const copper = new Copper(grid, random);
  const refs = new Refs(random);

  // Parts keep clear of the main chip so its buses have room to leave and turn.
  const margin = 9 * pitch;
  const held = grid.hold({
    x: chip.x - half - margin,
    y: chip.y - half - margin,
    w: 2 * (half + margin),
    h: 2 * (half + margin),
  });
  const states = placeSectors(grid, random, refs);
  const decouplers = placeDecoupling(grid, random, refs, states, () => copper.newId());

  const reach = (state: PartState, hops: number) => {
    state.hops = Math.min(state.hops ?? hops, hops);
  };
  grid.unhold(held);
  routeBuses(copper, chip, states, reach);
  linkAll(copper, states, reach);
  powerRails(copper, states);
  for (const d of decouplers) copper.stub(d.stub, (d.chip.hops ?? 3) + 1);
  // The far pads of neighbouring passives on one chip side are tied together like a ground ladder.
  for (let i = 1; i < decouplers.length; i++) {
    const a = decouplers[i - 1]!;
    const b = decouplers[i]!;
    if (a.chip !== b.chip || a.outer.dx !== b.outer.dx || a.outer.dy !== b.outer.dy) continue;
    copper.connect([pairOf(copper, a.outer, b.outer)], { hops: (a.chip.hops ?? 3) + 2, limit: 600, viaCost: Infinity });
  }
  fillBoard(copper, refs, states, TARGET_COVERAGE);
  const parts = [...states.map((s) => s.part), ...decouplers.map((d) => d.part)];
  return {
    traces: copper.traces,
    vias: [...copper.vias.values()],
    pads: copper.pads,
    parts,
    holes,
    labels: silkscreen(parts, pitch, MAX_LABELS),
    pitch,
    origin: { x: grid.originX, y: grid.originY },
  };
}
