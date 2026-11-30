import type { Board } from './board-types';

/** Generated boards of this session by size and seed, so reopening the About screen at the same size is instant. */
export class BoardCache {
  private readonly boards = new Map<string, Board>();

  /** The cached board, or the one `make` generates (once per width, height and seed). */
  get(width: number, height: number, seed: number, make: () => Board): Board {
    const key = `${width}x${height}:${seed}`;
    let found = this.boards.get(key);
    if (!found) {
      found = make();
      this.boards.set(key, found);
    }
    return found;
  }
}
