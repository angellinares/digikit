import type { Board } from './board-types';

/** The seed of the board the About screen shows. */
export const BOARD_SEED = 0x5eed;

/** Generated boards of this session by size and seed, so reopening the About screen at the same size is instant. */
export class BoardCache {
  private readonly boards = new Map<string, Board>();

  has(width: number, height: number, seed: number): boolean {
    return this.boards.has(`${width}x${height}:${seed}`);
  }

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
