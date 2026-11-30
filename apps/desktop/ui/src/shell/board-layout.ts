import { board } from './board-router';
import type { Board, Rect } from './board-types';
import { BOARD_SEED, type BoardCache } from './board-cache';

/** The About board for a screen size: the chip sits at 42% height, the text block under it is kept clear. Cached per size. */
export function aboutBoard(width: number, height: number, cache?: BoardCache): Board {
  const scale = (0.38 * Math.min(width, height)) / 512;
  const x = width / 2;
  const y = height * 0.42;
  const bottom = y + 256 * scale;
  const text: Rect = { x: width / 2 - 180, y: bottom + 8, w: 360, h: 102 };
  const make = () => board(width, height, { x, y, scale }, { seed: BOARD_SEED, keepOut: [text] });
  return cache ? cache.get(width, height, BOARD_SEED, make) : make();
}
