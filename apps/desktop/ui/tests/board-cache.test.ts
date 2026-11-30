import { expect, test, vi } from 'vitest';
import { BoardCache } from '../src/shell/board-cache';
import type { Board } from '../src/shell/about-board';

const empty = (): Board => ({
  traces: [],
  vias: [],
  pads: [],
  parts: [],
  holes: [],
  labels: [],
  pitch: 8,
  origin: { x: 0, y: 0 },
});

test('the same size and seed give the same board from one generator call', () => {
  const cache = new BoardCache();
  const make = vi.fn(empty);
  const first = cache.get(1500, 800, 1, make);
  expect(cache.get(1500, 800, 1, make)).toBe(first);
  expect(make).toHaveBeenCalledTimes(1);
});

test('another size or seed generates again, and the first stays cached', () => {
  const cache = new BoardCache();
  const make = vi.fn(empty);
  const first = cache.get(1500, 800, 1, make);
  const other = cache.get(1600, 900, 1, make);
  expect(other).not.toBe(first);
  expect(cache.get(1500, 800, 2, make)).not.toBe(first);
  expect(make).toHaveBeenCalledTimes(3);
  expect(cache.get(1500, 800, 1, make)).toBe(first);
  expect(make).toHaveBeenCalledTimes(3);
});

test('caches are independent of each other', () => {
  const make = vi.fn(empty);
  new BoardCache().get(10, 10, 1, make);
  new BoardCache().get(10, 10, 1, make);
  expect(make).toHaveBeenCalledTimes(2);
});
