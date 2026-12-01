import fs from 'node:fs';
import path from 'node:path';

/** Folders of a module that its own builds write: a change there is no edit. */
const BUILD_SEGMENTS = new Set(['build', 'target', 'node_modules', '.git', 'out', 'dist']);

/** Whether a change of FILE (relative to its watched folder) is an edit of the module's sources. */
export const isSourceChange = (file: string | null): boolean => {
  if (!file) return true;
  const parts = file.split(path.sep);
  return (
    !parts.some((p) => BUILD_SEGMENTS.has(p)) &&
    !parts[parts.length - 1]!.endsWith('~') &&
    !/(^|\/)\.[^/]*\.sw[a-p]$/.test(file)
  );
};

/** Watch DIRS (recursively); `onChange` runs for each edit. Returns the function that stops watching. */
export function watchDirs(dirs: string[], onChange: () => void): () => void {
  const watchers = dirs.map((dir) =>
    fs.watch(dir, { recursive: true }, (_event, file) => {
      if (isSourceChange(file)) onChange();
    }),
  );
  return () => watchers.forEach((w) => w.close());
}

export interface WatchOptions {
  /** One round: build, reload, run the keys, report. A throw is reported through `onError` and the loop goes on. */
  run(): Promise<void>;
  onError(error: unknown): void;
  watch(onChange: () => void): () => void;
  signal: AbortSignal;
  /** Edits that arrive within this time of each other are one round (an editor's save writes several files). */
  debounceMs?: number;
  /** Wall-clock pause between the first edit and the round. */
  pause?: (ms: number) => Promise<void>;
}

/**
 * Run once, then again after each edit until the signal aborts. Edits during a round make exactly one more round after it. Rounds never overlap.
 */
export async function watchLoop(o: WatchOptions): Promise<void> {
  const pause = o.pause ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms))); // wall-time: gathers the writes of one save
  let pending = false;
  let wake: (() => void) | undefined;
  const stop = o.watch(() => {
    pending = true;
    wake?.();
  });
  const round = async () => {
    try {
      await o.run();
    } catch (error) {
      o.onError(error);
    }
  };
  try {
    await round();
    while (!o.signal.aborted) {
      if (!pending)
        await new Promise<void>((resolve) => {
          wake = resolve;
          o.signal.addEventListener('abort', () => resolve(), { once: true });
        });
      wake = undefined;
      if (o.signal.aborted) break;
      await pause(o.debounceMs ?? 300);
      pending = false;
      await round();
    }
  } finally {
    stop();
  }
}
