import path from 'node:path';
import { expect, test } from 'vitest';
import { withWaitApi } from '@digi/regression/wait-api.ts';
import { type PatchedSession } from '@digi/regression/test-runtime.ts';
import { addedFactorOf, pcmStats } from '@digi/regression/runtime/pcm-files.ts';
import { bounded, rpc } from '@digi/regression/runtime/guest-access.ts';
import { captureNote, pausedTrigger } from '@digi/regression/runtime/note-capture.ts';
import { dspBytes, dspWords, runFrames, runToFrame, FREE_PC, rows } from '@digi/regression/runtime/dsp-state.ts';
import { inspect } from '@digi/regression/runtime/fx-evidence.ts';
import { pickSine } from '@digi/regression/runtime/panel-waits.ts';
import { withGainFxSession } from '@digi/regression/runtime/fx-live.ts';
import { slotBusAddress } from '@digi/regression/runtime/device-data.ts';
import { triggerFrame } from '@digi/regression/runtime/fixtures.ts';
import { record } from '@digi/regression/runtime/artifacts.ts';
import { FIRMWARE, describeOn } from '@digi/regression/runtime/devices.ts';
import { planSymbol } from '@digi/regression/runtime/runtime-plan.ts';

// Sine list position from the legacy DN2 fxsend scenario.
const sineHint = 5;

/** Preserve the legacy release-tail chord and no-note capture timing. */
async function captureSend(
  runtime: PatchedSession,
  file: string,
  chord: boolean,
  slotBus: number,
  artifacts: string,
  tag: string,
  fixedTrigger?: number,
): Promise<number> {
  const { session } = runtime;
  const until = (target: number) => runToFrame(session, target);
  const trigger = (down: boolean) => bounded(() => session.client.inputButton(session.key('TRIG 1'), down));
  await rpc(session, 'run.mode', { mode: 'paused' });
  await rpc(session, 'pcm.tap', { action: 'start' });
  await pickSine(withWaitApi(runtime), sineHint);
  const { current, trigger: next } = await pausedTrigger(session);
  const trig = fixedTrigger ?? next;
  record(artifacts, `${tag}-trigger-frame`, { current, triggerFrame: trig });
  // Chord: the key goes down at the trigger, up at +60, down at +120; the voice slots are read at +220.
  const during = async () => {
    await until(trig + 60);
    await trigger(false);
    await until(trig + 120);
    await trigger(true);
    await until(trig + 220);
    const bus = await dspBytes(session, slotBus, 16 * 256);
    const peaks = Array.from({ length: 16 }, (_, slot) => {
      let peak = 0;
      for (let sample = 0; sample < 64; sample++) {
        const value = bus.readFloatLE(slot * 256 + sample * 4);
        expect(Number.isFinite(value), 'voice bus sample is finite').toBe(true);
        peak = Math.max(peak, Math.abs(value));
      }
      return peak;
    });
    const sounding = peaks.filter((peak) => peak > 1e-5).length;
    record(artifacts, `${tag}-voice-slots`, { peaks, sounding });
    expect(sounding, 'two notes of track 1 sound in at least two voice slots').toBeGreaterThanOrEqual(2);
  };
  await captureNote(session, {
    file,
    trigger: trig,
    tag,
    length: chord ? 1500 : 750,
    tapStarted: true,
    skipStep: !chord,
    noPress: !chord,
    during: chord ? during : undefined,
  });
  return trig;
}

describeOn('dn2', `DN2 ${FIRMWARE.dn2} FX send voice slots`, () => {
  const audible = new WeakSet<PatchedSession>();
  const context = withGainFxSession('dn2', 'FX send DN2 chord/idle', {
    initial: 'wet',
    requireAudible: (runtime) => audible.has(runtime),
  });

  test('sums a release-tail chord and leaves free voice slots silent on the send route', async () => {
    const { fixture, plan, slots, artifacts, wet, rememberEpoch } = context;
    const slotBus = slotBusAddress('dn2', FIRMWARE.dn2);
    record(artifacts, 'send-slot-bus', { address: slotBus });
    const files: Record<string, string> = {};
    const initial = fixture.runtime;
    let previous = initial;
    // Established absolute frame target from the legacy DN2 fx-send fixture.
    const trigger = triggerFrame('dn2');
    for (const tag of ['chordzero', 'chordfull', 'idle'] as const) {
      const runtime = tag === 'chordzero' ? initial : await fixture.reload(wet);
      expect(runtime.session, 'all cases keep the owned daemon').toBe(initial.session);
      if (tag !== 'chordzero') expect(runtime.epoch).toBeGreaterThan(previous.epoch);
      previous = runtime;
      const state = await inspect(runtime, plan, slots, true, artifacts, `${tag}-initial`);
      rememberEpoch(state.epoch);
      const row = state.chain[0]!;
      expect(row[0], 'row 0 holds the effect').not.toBe(FREE_PC);
      expect(row[3], 'effect is enabled').toBe(1);
      expect(row.slice(18, 23), 'clean master route and zero amounts').toEqual([0, 0, 0, 0, 0]);
      const amounts = tag === 'idle' ? Array(4).fill(0x7f7f7f7f) : [tag === 'chordfull' ? 0x7f : 0, 0, 0, 0];
      const words: number[] = [1, ...amounts];
      const base = planSymbol(plan, 'fx.rows');
      await rpc(runtime.session, 'dsp.patch', {
        text: words
          .map((value, i) => `DM ${(base + 4 * (18 + i)).toString(16)} ${value.toString(16).padStart(8, '0')}\n`)
          .join(''),
      });
      expect((await rows(runtime.session, plan, slots))[0]!.slice(18, 23), 'send route and amounts read back').toEqual(
        words,
      );
      const file = path.join(artifacts, `${tag}.wav`);
      files[tag] = file;
      if (tag !== 'idle') audible.add(runtime);
      await captureSend(runtime, file, tag !== 'idle', slotBus, artifacts, tag, trigger);
      const after = (await rows(runtime.session, plan, slots))[0]!;
      expect(after[12], 'send adapter ran the effect').toBe(1);
      expect(after[14], 'effect remains enabled').toBe(0);
      expect(after[17], 'no effect fault').toBe(0);
      const n0 = (await dspWords(runtime.session, after[2]!, 1))[0]!;
      await runFrames(runtime.session, 100);
      const n1 = (await dspWords(runtime.session, after[2]!, 1))[0]!;
      record(artifacts, `${tag}-after-note`, { row: after, n0, n1 });
      expect(n0, 'effect call counter has advanced').toBeGreaterThan(1000);
      if (tag !== 'idle') {
        expect(n1 - n0, 'send effect runs once per block').toBeGreaterThanOrEqual(90);
        expect(n1 - n0).toBeLessThanOrEqual(110);
      } else {
        // Legacy idle checks call activity but deliberately does not constrain the delta.
        const pcm = pcmStats(file);
        record(artifacts, 'idle-pcm', pcm);
        expect(pcm.samples).toBeGreaterThan(1000);
        expect(pcm.finite).toBe(true);
        expect(pcm.peak, 'free slots contribute no signal').toBe(0);
      }
    }
    const factor = { added_factor: addedFactorOf(files.chordzero!, files.chordfull!) };
    record(artifacts, 'chord-added-factor', factor);
    expect(Math.abs(factor.added_factor / 0.5 - 1), 'send return carries half the sum of the chord slots').toBeLessThan(
      0.001,
    );
  }, 300_000);
});
