import { BOARD_SEED, type BoardCache } from './board-cache';
import type { Board } from './board-types';

/** Wait after start before generating, so the first screens are not slowed. */
export const WARMUP_DELAY = 2000;

export type WarmupDeps = {
  cache: BoardCache;
  /** The size About will open at. */
  size: () => { width: number; height: number };
  /** Generates the board; loaded on demand so the router stays out of the first bundle. */
  load?: () => Promise<(width: number, height: number, cache: BoardCache) => Board>;
  /** Runs `task` when the browser is idle; returns a cancel function. */
  schedule?: (task: () => void) => () => void;
};

const loadBoard = () => import('./board-layout').then((m) => m.aboutBoard);

/** Idle scheduling: `requestIdleCallback` after the delay, else a timeout. */
export function scheduleIdle(task: () => void, delay = WARMUP_DELAY): () => void {
  let idle: number | undefined;
  const timer = setTimeout(() => {
    if (typeof requestIdleCallback === 'function') idle = requestIdleCallback(task, { timeout: 4000 });
    else task();
  }, delay);
  return () => {
    clearTimeout(timer);
    if (idle !== undefined && typeof cancelIdleCallback === 'function') cancelIdleCallback(idle);
  };
}

/** Generates the About board for the current size into the cache in idle time; the returned function cancels. */
export function warmBoardCache(deps: WarmupDeps): () => void {
  let cancelled = false;
  const load = deps.load ?? loadBoard;
  const schedule = deps.schedule ?? scheduleIdle;
  const cancel = schedule(() => {
    const width = Math.max(1, deps.size().width);
    const height = Math.max(1, deps.size().height);
    if (deps.cache.has(width, height, BOARD_SEED)) return;
    void load().then(
      (make) => {
        if (!cancelled) make(width, height, deps.cache);
      },
      () => {},
    );
  });
  return () => {
    cancelled = true;
    cancel();
  };
}
