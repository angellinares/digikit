import type { Clock } from '@digi/dk-session';

/**
 * A `Clock` that moves only when a wait pauses it: `t` is the emulated ms, `pauses` the ms of each pause. `onPause` runs after each
 * pause with the pause count, so a test can change the device between rounds of a wait.
 */
export class FakeClock implements Clock {
  t = 0;
  pauses: number[] = [];
  readonly #onPause: (count: number, ms: number) => void;

  constructor(onPause: (count: number, ms: number) => void = () => {}) {
    this.#onPause = onPause;
  }

  async now() {
    return this.t;
  }

  async pause(ms: number) {
    this.t += ms;
    this.pauses.push(ms);
    this.#onPause(this.pauses.length, ms);
  }
}
