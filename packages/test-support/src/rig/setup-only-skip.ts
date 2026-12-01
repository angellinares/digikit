import { beforeEach } from 'vitest';
import { SETUP_ONLY_NOTE } from './setup-only.ts';

/** For a hook that ran the setup of a rig: skip every test of the block once `stopped()` says setup ended at the stop point. */
export function skipWhenStopped(stopped: () => boolean): void {
  beforeEach((context) => {
    if (stopped()) context.skip(SETUP_ONLY_NOTE);
  });
}
