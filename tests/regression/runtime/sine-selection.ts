import { expect } from 'vitest';
import { word } from '@digi/test-support';
import { type FxProfile } from './device-data.ts';
import { pickSine, type Rt } from './panel-waits.ts';
import { withPausedFxProtocol } from './paused-fx-protocol.ts';

/** DT2 retains the legacy selected-type readback and adjacent-list-position retries. */
export async function selectSine(runtime: Rt, profile: FxProfile): Promise<void> {
  const hint = runtime.session.options.device === 'dt2' ? 7 : 5;
  const sine = (await withPausedFxProtocol(runtime, (dk) => dk.modules())).find(
    (module) => module.name === 'test/sine',
  );
  expect(sine, 'sine is registered').toBeDefined();
  const want = sine!.types[0];
  expect(want).toBeDefined();
  for (const downs of runtime.session.options.device === 'dt2'
    ? [hint, hint + 1, hint - 1, hint + 2, hint + 3]
    : [hint]) {
    await pickSine(runtime, downs);
    if (runtime.session.options.device !== 'dt2') return;
    if ((((await word(runtime.session, profile.track_type_word)) >>> 8) & 0xff) === want) return;
  }
  expect(((await word(runtime.session, profile.track_type_word)) >>> 8) & 0xff, 'selected DT2 sine type').toBe(want);
}
