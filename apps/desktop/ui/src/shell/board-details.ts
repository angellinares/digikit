import type { Hole, Label, Part, Rect } from './board-types';
import type { Random } from './board-random';

/** Two to four mounting holes near the board corners (none on a small board). */
export function mountingHoles(width: number, height: number, pitch: number, random: Random): Hole[] {
  if (Math.min(width, height) < 420) return [];
  const inset = 8 + 2.8 * pitch;
  return random
    .shuffle([0, 1, 2, 3])
    .slice(0, random.int(2, 4))
    .map((corner) => ({
      x: corner & 1 ? width - inset : inset,
      y: corner & 2 ? height - inset : inset,
      r: pitch * 1.1,
    }));
}

/** The copper keep-out square around a mounting hole. */
export const holeClearance = (hole: Hole, pitch: number): Rect => {
  const half = 2.4 * pitch;
  return { x: hole.x - half, y: hole.y - half, w: 2 * half, h: 2 * half };
};

/** Silkscreen reference designators above (or under) parts; the big parts first, at most `max` in all. */
export function silkscreen(parts: Part[], pitch: number, max: number): Label[] {
  const size = Math.max(7, Math.min(10, pitch * 0.85));
  const order = [...parts].sort((a, b) => Number(b.pads.length > 2) - Number(a.pads.length > 2));
  return order.slice(0, max).map((part) => {
    const o = part.outline;
    const above = o.y - size - 3;
    return { text: part.ref, x: o.x, y: above >= 10 ? above : o.y + o.h + 3 };
  });
}
