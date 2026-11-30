import { expect, test, vi } from 'vitest';
import { BOARD_SEED, BoardCache } from '../src/shell/board-cache';
import { warmBoardCache } from '../src/shell/board-warmup';
import { createSceneWarmer } from '../src/shell/about-loader';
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

function setup(cache = new BoardCache()) {
  const tasks: Array<() => void> = [];
  const cancel = vi.fn();
  const make = vi.fn((w: number, h: number, c: BoardCache) => c.get(w, h, BOARD_SEED, empty));
  const load = vi.fn(() => Promise.resolve(make));
  const stop = warmBoardCache({
    cache,
    size: () => ({ width: 1400, height: 900 }),
    load,
    schedule: (task) => {
      tasks.push(task);
      return cancel;
    },
  });
  return { cache, tasks, cancel, make, load, stop };
}

test('nothing is generated until the scheduler runs the task', () => {
  const { cache, load } = setup();
  expect(load).not.toHaveBeenCalled();
  expect(cache.has(1400, 900, BOARD_SEED)).toBe(false);
});

test('the idle task fills the cache for the current size', async () => {
  const { cache, tasks } = setup();
  tasks[0]!();
  await vi.waitFor(() => expect(cache.has(1400, 900, BOARD_SEED)).toBe(true));
});

test('a size that is already cached is skipped without loading the generator', () => {
  const cache = new BoardCache();
  cache.get(1400, 900, BOARD_SEED, empty);
  const { tasks, load } = setup(cache);
  tasks[0]!();
  expect(load).not.toHaveBeenCalled();
});

test('cancelling cancels the schedule and drops a generator that loads late', async () => {
  const { cache, tasks, cancel, make, stop } = setup();
  tasks[0]!();
  stop();
  expect(cancel).toHaveBeenCalledTimes(1);
  await Promise.resolve();
  await Promise.resolve();
  expect(make).not.toHaveBeenCalled();
  expect(cache.has(1400, 900, BOARD_SEED)).toBe(false);
});

test('hovering the About entry loads the scene once', () => {
  const load = vi.fn(() => Promise.resolve({}));
  const warm = createSceneWarmer(load);
  warm();
  warm();
  expect(load).toHaveBeenCalledTimes(1);
});

test('a failed scene load may be tried again on the next hover', async () => {
  const load = vi.fn(() => Promise.reject(new Error('offline')));
  const warm = createSceneWarmer(load);
  warm();
  await Promise.resolve();
  await Promise.resolve();
  warm();
  expect(load).toHaveBeenCalledTimes(2);
});
