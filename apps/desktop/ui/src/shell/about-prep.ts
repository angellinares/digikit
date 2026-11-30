/** Delay after the last hover before an unused prepared scene is destroyed. */
export const PREPARED_TTL = 8000;

export type PreparerDeps<P> = {
  /** Builds the scene's expensive parts off-screen. */
  create: () => Promise<P>;
  destroy: (prepared: P) => void;
  ttl?: number;
};

/**
 * Holds one prepared scene between a hover and the open that uses it. Hovering again keeps it alive; an open takes it
 * (and owns it); with no open it is destroyed after the delay, so a closed screen holds no GPU context.
 */
export function createScenePreparer<P>(deps: PreparerDeps<P>) {
  const ttl = deps.ttl ?? PREPARED_TTL;
  let pending: Promise<P | undefined> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Bumped by expiry so a creation that finishes late knows it is no longer wanted.
  let generation = 0;

  const expire = () => {
    timer = undefined;
    generation++;
    const old = pending;
    pending = undefined;
    void old?.then((prepared) => {
      if (prepared !== undefined) deps.destroy(prepared);
    });
  };

  return {
    /** Starts preparing (once) and restarts the expiry timer. */
    prepare() {
      clearTimeout(timer);
      timer = setTimeout(expire, ttl);
      if (pending) return;
      const mine = ++generation;
      pending = deps.create().then(
        (prepared) => {
          if (mine === generation) return prepared;
          deps.destroy(prepared);
          return undefined;
        },
        () => {
          if (mine === generation) pending = undefined;
          return undefined;
        },
      );
    },
    /** The prepared scene if one is made or being made; the caller owns it. */
    take(): Promise<P | undefined> {
      clearTimeout(timer);
      timer = undefined;
      const taken = pending;
      pending = undefined;
      return taken ?? Promise.resolve(undefined);
    },
    dispose() {
      clearTimeout(timer);
      timer = undefined;
      expire();
    },
  };
}
