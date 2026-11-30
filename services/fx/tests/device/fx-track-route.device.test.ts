import path from 'node:path';
import { button, encoder, word } from '@digi/test-support';
import { expect, test } from 'vitest';
import { addedFactorOf, compare } from '@digi/regression/runtime/pcm-files.ts';
import { bounded, rpc } from '@digi/regression/runtime/guest-access.ts';
import { pausedTrigger } from '@digi/regression/runtime/note-capture.ts';
import { REDRAW, SETTLE, viewChange } from '@digi/regression/runtime/panel-waits.ts';
import { FX, SINE } from '@digi/regression/runtime/fixtures.ts';
import { stockPages } from '@digi/regression/runtime/fx-pages-ui.ts';
import { shot, selectSine } from '@digi/regression/runtime/fx-session.ts';
import {
  amountShown,
  kitMenu,
  kitSlotOne,
  selectTrack,
  setAmount,
  soundImage,
  trackNote,
} from '@digi/regression/runtime/fx-track-ui.ts';
import { record } from '@digi/regression/runtime/artifacts.ts';
import { lockCheck } from '@digi/regression/runtime/project-kit.ts';
import { overlayWrites } from '@digi/regression/runtime/write-safety.ts';
import { sendKey, trackRouteSuite } from './fx-track-route-support.ts';

// Track FX send page (setup: fx-track-route-support.ts). One session per device runs the stock, send, kit and lock cases in this order
// after one base capture: the cases share the three cards (sine, master, send), so a boot and a plan are paid once, not per file.
// What the host proves (not repeated here): which effects get a send cell and the send limit (services/fx/tests/table.rs, contract.rs), the template and
// send row words of the table (table.rs), the settings value of a send amount and the route byte (services/fx/src/fxsend/tests.rs), and the gain law of
// the send hook (runtime/platform/fx/tests/fx-send.rig.test.ts).

trackRouteSuite('route', { initial: 'sine', presets: ['sine', 'master', 'send', 'send2'], base: true }, (t) => {
  const { device, context, triggerFrame, base, pcm, locks, sym, chain, amounts, capacity, settings, pageTwo } = t;
  const boot = t.booter('sine');
  test('preserves stock pixels, stock PCM and master effects without a send amount', async () => {
        // stock FX pixels and PCM equal the image without the hook
        console.info('track FX leg:', 'stock FX pixels and PCM equal the image without the hook');
        {
          const { runtime, state } = await boot('stock', [SINE], 'sine');
          expect(state.results).toEqual([0]);
          // no effect is loaded, so the fx service is not on the card and the stock key list is untouched: there is no `DKRT_FXP_SEND_COUNT` to read
          await selectSine(runtime, context.profile);
          await runtime.ui.tap('FX', { until: { ms: 400, why: REDRAW } });
          expect(await shot(runtime.session, context.artifacts, 'stock-fx1')).toBe(base.hash);
          await runtime.ui.tap('NO', { until: { ms: 300, why: REDRAW } });
          expect(await stockPages(runtime, context.artifacts, 'stock-fx'), 'stock DEL/REV/CHO pixels').toEqual(base.pages);
          await runtime.ui.tap('NO', { until: { ms: 300, why: REDRAW } });
          const file = path.join(context.artifacts, 'stock.wav');
          await trackNote(runtime, file, triggerFrame);
          await capacity(runtime, 0);
          await compare(base.pcm, file, 1, context.artifacts, 'stock-no-hook', true);
          await context.evidence(runtime, 'stock-audible', true);
        }


        // a master effect preserves the original FX pixels and has no send amount
        console.info('track FX leg:', 'a master effect preserves the original FX pixels and has no send amount');
        {
          const { runtime, state } = await boot('master', [SINE, FX], 'master');
          expect(state.results).toEqual([0, 0]);
          // the route flags of the effect row are host-tested (services/fx/tests/builder.rs `an_effect_without_routes_runs_on_the_master_only_...`)
          expect((await chain(runtime))[0]![0]).not.toBe(0xffffffff);
          await selectSine(runtime, context.profile);
          await runtime.ui.tap('FX', { until: { ms: 400, why: REDRAW } });
          expect(await shot(runtime.session, context.artifacts, 'master-fx1')).toBe(base.hash);
          await capacity(runtime, 0);
        }

  });

  test('send knobs affect only their Sound word, track DSP amounts and settings, with squared PCM gain', async () => {
        // dry input remains available as a separate send PCM control
        console.info('track FX leg:', 'dry input remains available as a separate send PCM control');
        {
          const { runtime } = await boot('dry', [SINE], 'sine');
          await selectSine(runtime, context.profile);
          const file = path.join(context.artifacts, 'dry.wav');
          await trackNote(runtime, file, triggerFrame);
          pcm.set('dry', file);
          await context.evidence(runtime, 'dry-audible', true);
        }


        // send knobs affect only their Sound word, track DSP amounts and settings, with squared PCM gain
        console.info(
          'track FX leg:',
          'send knobs affect only their Sound word, track DSP amounts and settings, with squared PCM gain',
        );
        {
          const { runtime, state } = await boot('send', [SINE, FX], 'send');
          const { session } = runtime;
          const { profile, artifacts } = context;
          expect(state.results).toEqual([0, 0]);
          expect((await chain(runtime))[0]![0]).not.toBe(0xffffffff);
          const classes = profile.value_classes;
          // the value class words of the stock class table: the send knob has no p-lock control, the stock send template has one
          expect((await word(session, classes + 0x44 * profile.fx.template_percent)) & 9).not.toBe(0);
          expect((await word(session, classes + 0x44 * profile.fx.send_template)) & 9, 'stock send lock control').toBe(
            0,
          );
          await capacity(runtime, 1);
          await selectSine(runtime, profile);
          await runtime.ui.tap('FX', { until: { ms: 400, why: REDRAW } });
          const page1 = await shot(session, artifacts, 'send-page1');
          await runtime.ui.tap('FX', { until: { ms: 400, why: REDRAW } });
          const page2 = await shot(session, artifacts, 'send-page2-track1');
          expect(page1).not.toBe(base.hash);
          expect(page2).not.toBe(page1);
          await runtime.ui.tap('FX', { until: { ms: 400, why: REDRAW } });
          expect(await shot(session, artifacts, 'send-page1-again')).toBe(page1);
          await runtime.ui.tap('FX', { until: { ms: 400, why: REDRAW } });
          const before = await soundImage(session, profile, 0);
          for (const index of profile.fx.send_indices) expect(before[0x14 / 2 + index]).toBe(0);
          await setAmount(runtime, profile, 'ENC A', 0, 40);
          await shot(session, artifacts, 'send-turning');
          const after = await soundImage(session, profile, 0);
          expect(
            after.flatMap((value, index) => (value === before[index] ? [] : [index])),
            'no other Sound word changes, record slot included',
          ).toEqual([0x14 / 2 + profile.fx.send_indices[0]!]);
          await runtime.ui.wait({ ms: 300, why: SETTLE });
          expect(await amounts(runtime)).toEqual([40, ...Array(15).fill(0)]);
          await pageTwo(runtime);
          const at40 = await shot(session, artifacts, 'send-page2-track1-40');
          await selectTrack(runtime, 2);
          await shot(session, artifacts, 'send-page2-track2-after-select');
          expect(await amountShown(session, profile, 1)).toBe(0);
          await pageTwo(runtime);
          await shot(session, artifacts, 'send-page2-track2-0');
          await setAmount(runtime, profile, 'ENC A', 1, 100);
          await shot(session, artifacts, 'send-turning-track2');
          await runtime.ui.wait({ ms: 300, why: SETTLE });
          expect((await amounts(runtime)).slice(0, 2)).toEqual([40, 100]);
          await selectTrack(runtime, 1);
          await pageTwo(runtime);
          const back = await shot(session, artifacts, 'send-page2-track1-back');
          expect(back === at40 || (await amountShown(session, profile, 0)) === 40).toBe(true);
          await runtime.ui.wait({ ms: 2600, why: SETTLE });
          const stored = await settings(runtime, 'send-after');
          expect(stored.seq).toBeGreaterThan(1);
          expect(stored.entries.get(sendKey)?.startsWith('2864'), 'the stored amounts of tracks 1 and 2').toBe(true);
          const writes = overlayWrites(stored.overlay, device);
          record(artifacts, 'send-store-writes', writes);
          const allowed = [
            profile.settings.copy_a,
            profile.settings.copy_b,
            profile.selection.copy_a,
            profile.selection.copy_b,
          ];
          expect(writes.store_sectors.every((sector) => allowed.includes(sector))).toBe(true);
          expect(
            writes.store_sectors.some(
              (sector) => sector === profile.settings.copy_a || sector === profile.settings.copy_b,
            ),
          ).toBe(true);
          await runtime.ui.tap('NO', { until: { ms: 300, why: REDRAW } });
          const file = path.join(artifacts, 'send.wav');
          await trackNote(runtime, file, (await pausedTrigger(session)).trigger);
          pcm.set('send', file);
          const result = { added_factor: addedFactorOf(pcm.get('dry')!, file) };
          record(artifacts, 'send-added-factor', result);
          // the exact law 0.5 * (amount / 127) squared is on the rig; the device shows that the send hook is on the real firmware and is audible
          const law = 0.5 * (40 / 127) ** 2;
          expect(result.added_factor).toBeGreaterThan(0);
          expect(result.added_factor / law).toBeGreaterThan(0.5);
          expect(result.added_factor / law).toBeLessThan(2);
          await context.evidence(runtime, 'send-audible', true);
        }

  });

  test('kit loading never zeros amounts and another pattern receives the same settings', async () => {
        // kit loading never zeros amounts and another pattern receives the same settings
        console.info('track FX leg:', 'kit loading never zeros amounts and another pattern receives the same settings');
        {
          const { runtime } = await boot('kit', [SINE, FX], 'send');
          const { session } = runtime;
          const { profile, artifacts } = context;
          await selectSine(runtime, profile);
          await pageTwo(runtime);
          await setAmount(runtime, profile, 'ENC A', 0, 40);
          await kitMenu(runtime, 1);
          await runtime.ui.tap('YES', { until: { ms: 600, why: REDRAW } });
          await kitSlotOne(runtime);
          await shot(session, artifacts, 'kit-save-slot');
          await runtime.ui.tap('YES', { until: { ms: 600, why: REDRAW } });
          await runtime.ui.tap('YES', { until: { ms: 1500, why: REDRAW } });
          await shot(session, artifacts, 'kit-saved');
          await runtime.ui.wait({ ms: 500, why: SETTLE });
          await selectTrack(runtime, 2);
          await pageTwo(runtime);
          await setAmount(runtime, profile, 'ENC A', 1, 100);
          await runtime.ui.wait({ ms: 2600, why: SETTLE });
          const nload = await word(session, sym('fxp_nload'));
          await kitMenu(runtime, 0);
          await runtime.ui.tap('YES', { until: { ms: 700, why: REDRAW } });
          await kitSlotOne(runtime);
          const seen: [number, number][] = [];
          try {
            await bounded(() => session.client.inputButton(session.key('YES'), true));
            for (let ms = 0; ms < 700; ms += 2) {
              await runtime.ui.wait({ ms: 2, why: SETTLE });
              const value = (await chain(runtime))[0]![19]!;
              if (!seen.length || seen.at(-1)![1] !== value) seen.push([ms, value]);
              if (ms === 60) await bounded(() => session.client.inputButton(session.key('YES'), false));
            }
          } finally {
            await bounded(() => session.client.inputButton(session.key('YES'), false));
          }
          await runtime.ui.wait({ ms: 500, why: SETTLE });
          expect(await word(session, sym('fxp_nload'))).not.toBe(nload);
          expect(await word(session, sym('DKRT_FXS') + 16)).toBeGreaterThan(0);
          expect(await amountShown(session, profile, 0)).toBe(40);
          expect(await amountShown(session, profile, 1)).toBe(100);
          expect(seen.length).toBeGreaterThan(0);
          expect(seen.every(([, value]) => value === seen[0]![1])).toBe(true);
          expect(seen[0]![1] & 0xffff).toBe((100 << 8) | 40);
          record(artifacts, 'kit-2ms-amount-observations', seen);
          const firstKit = await word(session, profile.fx.kit_ptr);
          await runtime.ui.tap('PTN', { until: { ms: 800, why: REDRAW } });
          await runtime.ui.tap('TRIG 2', { until: { ms: 300, why: REDRAW } });
          await runtime.ui.wait({ ms: 1500, why: SETTLE });
          expect(await word(session, profile.fx.kit_ptr), 'A02 owns another kit object').not.toBe(firstKit);
          expect(await amountShown(session, profile, 0)).toBe(40);
          expect(await amountShown(session, profile, 1)).toBe(100);
          expect((await amounts(runtime)).slice(0, 2)).toEqual([40, 100]);
          await runtime.ui.tap('PTN', { until: { ms: 800, why: REDRAW } });
          await runtime.ui.tap('TRIG 1', { until: { ms: 1500, why: REDRAW } });
          expect(await amountShown(session, profile, 0)).toBe(40);
          expect(await amountShown(session, profile, 1)).toBe(100);
          await runtime.ui.wait({ ms: 2600, why: SETTLE });
          expect((await settings(runtime, 'kit-after')).entries.get(sendKey)?.slice(0, 4)).toBe('2864');
        }

  });

  test('the second send effect reaches its own send-cell row word', async () => {
        if (context.sendSlots < 2) return;
        const { runtime, state } = await boot('send2', [SINE, FX, `${FX}-2`], 'send2');
        const { profile } = context;
        expect(state.results).toEqual([0, 0, 0]);
        await capacity(runtime, 2);
        await selectSine(runtime, profile);
        await runtime.ui.tap('FX', { until: { ms: 400, why: REDRAW } });
        await runtime.ui.tap('FX', { until: { ms: 400, why: REDRAW } });
        await setAmount(runtime, profile, 'ENC A', 0, 40);
        await setAmount(runtime, profile, 'ENC B', 0, 30, 1);
        await runtime.ui.wait({ ms: 300, why: SETTLE });
        expect((await amounts(runtime, 1))[0], 'the second send cell reaches the second row').toBe(30);
        expect((await amounts(runtime, 0))[0]).toBe(40);
  });

  test('project save controls stay ordered: base, none, amount, send', async () => {
        for (const turn of ['base', 'none', 'amount', 'send'] as const) {
          // Project save controls stay ordered: base, none, amount, send.
          console.info('track FX leg:', `project save control: ${turn}`);
          {
            const { runtime } = await boot(`lock-${turn}`, [SINE, FX], 'send');
            const { session } = runtime;
            const { artifacts, profile } = context;
            await selectSine(runtime, profile);
            await runtime.ui.tap('NO', { until: { ms: 300, why: REDRAW } });
            if (turn === 'send' || turn === 'amount') await pageTwo(runtime);
            await shot(session, artifacts, `lock-${turn}-page`);
            const held = turn === 'none' || turn === 'send';
            let cc: { hex: string };
            try {
              if (held) {
                await runtime.ui.tap('RECORD', { until: { ms: 200, why: REDRAW } });
                await runtime.ui.tap('TRIG 1', { until: { ms: 200, why: REDRAW } });
                await bounded(() => session.client.inputButton(session.key('TRIG 1'), true));
                await runtime.ui.wait({ ms: 100, why: SETTLE });
              }
              await rpc(session, 'midi.out');
              if (turn === 'amount') await setAmount(runtime, profile, 'ENC A', 0, 40);
              else if (turn === 'send') {
                await bounded(() => session.client.inputTurn(encoder('ENC A'), 11));
                await runtime.ui.wait({ ms: 10, why: SETTLE });
              }
              await runtime.ui.wait({ ms: 300, why: SETTLE });
              await shot(session, artifacts, `lock-${turn}-turned`);
              cc = await rpc<{ hex: string }>(session, 'midi.out');
            } finally {
              if (held) await bounded(() => session.client.inputButton(session.key('TRIG 1'), false));
            }
            if (held) {
              await runtime.ui.wait({ ms: 300, why: SETTLE });
              await runtime.ui.tap('RECORD', { until: { ms: 300, why: REDRAW } });
            }
            const shown = await amountShown(session, profile, 0);
            await runtime.ui.tap('SETTINGS', { until: viewChange('SETTINGS list'), held: 'FUNC' });
            await runtime.ui.tap('YES', { until: viewChange('slot list or name editor') });
            await runtime.ui.tap('YES', { until: { ms: 500, why: REDRAW } });
            await runtime.ui.wait({ ms: 3500, why: SETTLE });
            const overlay = path.join(artifacts, `lock-${turn}.overlay.bin`);
            await rpc(session, 'card.overlay', { path: overlay });
            locks.set(turn, { overlay, cc: cc!.hex, shown });
            record(artifacts, `lock-${turn}-result`, { overlay, cc: cc!.hex, shown });
            if (turn === 'send') {
              const result = lockCheck(device, context.baseline('send').cardImage!, {
                base: locks.get('base')!.overlay,
                none: locks.get('none')!.overlay,
                amount: locks.get('amount')!.overlay,
                send: locks.get('send')!.overlay,
              });
              record(artifacts, 'lock-project-byte-oracles', result);
              expect(result.trig_changed_bytes, 'panel script records a trig: method control').toBeGreaterThan(0);
              // The legacy script could not produce a stock-knob lock control. Preserve
              // its bounded claim: same pattern bytes, supported by the class flag above.
              expect(result.send_changed_bytes, 'held send turn saves no lock bytes').toBe(0);
              expect(locks.get('amount')!.shown).toBe(40);
              expect(
                (result.amount_diff.differBytes.kit ?? 0) + (result.amount_diff.differBytes.pool ?? 0),
                'amount saves no kit or Sound record bytes',
              ).toBe(0);
              expect(locks.get('send')!.cc, 'send knob emits no MIDI CC').toBe('');
            }
          }
        }
  });
});
