import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { record } from '@digi/regression/runtime/artifacts.ts';
import { DEVICES, FIRMWARE } from '@digi/regression/runtime/devices.ts';
import { planSymbol } from '@digi/regression/runtime/runtime-plan.ts';
import { triggerFrame as triggerFor } from '@digi/regression/runtime/fixtures.ts';
import { addedFactorOf, compare } from '@digi/regression/runtime/pcm-files.ts';
import { capture } from '@digi/regression/runtime/note-capture.ts';
import { dspWords, runFrames, rows } from '@digi/regression/runtime/dsp-state.ts';
import { inspect } from '@digi/regression/runtime/fx-evidence.ts';
import { rpc } from '@digi/regression/runtime/guest-access.ts';
import { type PatchedSession } from '@digi/regression/test-runtime.ts';
import { withGainFxSession } from '@digi/regression/runtime/fx-live.ts';
import { hasSlotBus } from '@digi/regression/runtime/device-data.ts';
import { chordCase } from './fx-send-chord.ts';

for (const device of DEVICES) {
  describe(`${device.toUpperCase()} ${FIRMWARE[device]} FX SEND`, () => {
    // sine list position on the track page (the legacy fx-send scenario lists)
    const hint = device === 'dt2' ? 7 : 5;
    // every capture of the amounts case is audible; the free voice slots of the chord case are silent by design
    const audible = new WeakSet<PatchedSession>();
    const context = withGainFxSession(device, 'FX SEND zero/dry/other/full', {
      initial: 'wet',
      requireAudible: (runtime) => audible.has(runtime),
    });
    // The rig (fx-send.rig.test.ts) proves the squared gain law ('the gain is the amount squared over 127 squared') and the routine's indexing
    // ('only tracks with an amount contribute'). The device cases prove the bus wiring through the patched stock image: zero equals dry bit for bit,
    // `other` (track 0 amount 0, track 1 amount 127, sine on track 0) is also bit-identical to dry, which is the only real-bus proof of track
    // isolation, and a full amount adds half the input.
    test('isolates common send amounts and adds half the input at a full amount', async () => {
      const { fixture, plan, dry, wet, slots, artifacts, rememberEpoch } = context;
      // Legacy fx-send-{dt2,dn2}.toml list positions. This is the accepted audible-input
      // contract; direct selected-type observations remain in the legacy basic dry/full legs.
      const initial = fixture.runtime;
      const pcm = new Map<string, string>();
      let previous = initial;
      // Established absolute frame targets from the legacy fx-send DT2/DN2 fixtures.
      // Every independent baseline must reach this target with the existing setup margin.
      const triggerFrame = triggerFor(device);
      record(artifacts, 'send-trigger-frame', { triggerFrame });
      for (const [tag, amount] of [
        ['zero', 0],
        ['dry', null],
        ['other', 0x7f00],
        ['full', 0x7f],
      ] as const) {
        const runtime = tag === 'zero' ? initial : await fixture.reload(amount === null ? dry : wet);
        expect(runtime.session).toBe(initial.session);
        if (tag !== 'zero') {
          expect(runtime.epoch).toBeGreaterThan(previous.epoch);
          await expect(previous.dk.info()).rejects.toThrow();
        }
        previous = runtime;
        audible.add(runtime);
        const state = await inspect(runtime, plan, slots, amount !== null, artifacts, `send-${tag}`);
        rememberEpoch(state.epoch);
        if (amount !== null) {
          const before = state.chain[0]!;
          expect(before[0]).not.toBe(0xffffffff);
          expect(before[3], 'effect is enabled before routing').toBe(1);
          expect(before.slice(18, 23), 'default master route and all send amounts').toEqual([0, 0, 0, 0, 0]);
          const base = planSymbol(plan, 'fx.rows');
          await rpc(runtime.session, 'dsp.patch', {
            text: `DM ${(base + 18 * 4).toString(16)} 00000001\nDM ${(base + 19 * 4).toString(16)} ${amount.toString(16).padStart(8, '0')}\n`,
          });
          const routed = (await rows(runtime.session, plan, slots))[0]!;
          expect(routed.slice(18, 23), 'send route and packed track amounts read back').toEqual([1, amount, 0, 0, 0]);
        }
        const file = path.join(artifacts, `send-${tag}.wav`);
        await capture(runtime, file, hint, triggerFrame);
        pcm.set(tag, file);
        if (amount !== null) {
          const after = (await rows(runtime.session, plan, slots))[0]!;
          expect(after[12], 'send effect ran').toBe(1);
          expect(after[14], 'send effect remains active').toBe(0);
          expect(after[17], 'send effect has no fault').toBe(0);
          const n0 = (await dspWords(runtime.session, after[2]!, 1))[0]!;
          await runFrames(runtime.session, 100);
          const n1 = (await dspWords(runtime.session, after[2]!, 1))[0]!;
          expect(n0).toBeGreaterThan(1000);
          expect(n1 - n0, 'send runs once per block, without a second master-chain call').toBeGreaterThanOrEqual(90);
          expect(n1 - n0).toBeLessThanOrEqual(110);
          record(artifacts, `send-${tag}-after-note`, { row: after, counts: [n0, n1] });
        }
      }
      for (const tag of ['zero', 'other']) {
        await compare(pcm.get('dry')!, pcm.get(tag)!, 1, artifacts, `send-${tag}`, true);
      }
      const added = async (tag: string) => {
        const result = { added_factor: addedFactorOf(pcm.get('zero')!, pcm.get(tag)!) };
        record(artifacts, `send-${tag}-added-factor`, result);
        return result.added_factor;
      };
      const full = await added('full');
      expect(Math.abs(full / 0.5 - 1), 'full send adds half the input').toBeLessThan(0.001);
      // ZERO is independently bit-identical to DRY above; a nonzero added factor
      // against ZERO proves FULL differs from DRY without treating an expected
      // comparator mismatch (its nonzero CLI exit) as an analysis failure.
      expect(full, 'full return changes dry PCM').not.toBe(0);
    });

    // the release-tail chord and the idle voice slots read the voice slot bus, which the port of a device names (DN2)
    test.skipIf(!hasSlotBus(device, FIRMWARE[device]))(
      'sums a release-tail chord and leaves free voice slots silent on the send route',
      () => chordCase(context, device, hint, audible),
      300_000,
    );
  });
}
