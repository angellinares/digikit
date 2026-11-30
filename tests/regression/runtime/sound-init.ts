import { soundMenuFacts, type Device } from '@digi/test-support';
import { stableFrameHash, type Rt } from './panel-waits.ts';
import { soundWord, viewChanged, type ViewWatch } from './machine-list.ts';
import type { FirmwareView } from '@digi/dk-session';

/**
 * A known starting sound for the tests of a device with a sound menu that play a machine on a track: the stock INIT TRACK SOUND of the SOUND menu (manual 8.6.8; `[ui.sound_menu]` of the device
 * file). The factory project's sounds carry LFOs that nobody turned off (a random LFO on the first machine knob moves a SHOT sample index every ~250 ms, a second one the
 * third knob), and a machine change resets only the machine's own parameters, so a test that wants a quiet, repeatable track inits it first. Every step waits on the view
 * stack or on the sound object, never on time. `base` is the main screen's view (the `withViewObserver` callback's first argument).
 */
export async function initTrackSounds(
  rt: Rt,
  device: Device,
  watch: ViewWatch,
  base: FirmwareView,
  tracks: number[],
): Promise<void> {
  const facts = soundMenuFacts(device);
  if (!facts) throw new Error(`${device} has no [ui.sound_menu] facts in its device file`);
  const changed = viewChanged(watch);
  const top = () => watch.current();
  for (const track of tracks) {
    await rt.ui.tap(`TRIG ${track}`, { until: { drained: true } });
    // Back on the main screen first (a menu or window of an earlier step may still be up).
    for (let guard = 0; (await top()).object !== base.object; guard++) {
      if (guard >= 4) throw new Error('the main screen does not come back');
      await rt.ui.tap(facts.cancelKey, { until: changed });
    }
    await rt.ui.tap(facts.openKey, { held: facts.openHeld, until: changed });
    await stableFrameHash(rt);
    for (let i = 0; i < facts.initRow; i++) await rt.ui.tap(facts.nextKey, { until: { drained: true } });
    await rt.ui.tap(facts.confirmKey, { until: changed }); // the confirm window of INIT TRACK SOUND
    await stableFrameHash(rt);
    await rt.ui.tap(facts.confirmKey, {
      until: {
        state: () => Promise.all(facts.resetIndices.map(({ index }) => soundWord(rt, device, track, index))),
        done: (words: number[]) => words.every((w, i) => w === facts.resetIndices[i]!.value),
        what: `the sound of track ${track} holds its default LFO destinations and depths`,
        withinMs: 5000,
      },
    });
  }
  for (let guard = 0; (await top()).object !== base.object; guard++) {
    if (guard >= 4) throw new Error('the main screen does not come back after INIT TRACK SOUND');
    await rt.ui.tap(facts.cancelKey, { until: changed });
  }
}
