import { expect, test } from 'vitest';
import { bootInfo } from '@digi/regression/runtime/guest-mailbox.ts';
import { currentRecord } from '@digi/regression/runtime/card-record.ts';
import { CARD_SYMBOLS } from '@digi/regression/runtime/card-symbols.ts';
import { cardRigs } from '@digi/regression/runtime/card-rig.ts';
import { DEBUG_MODULE } from '@digi/regression/runtime/debug-module.ts';
import { RT } from '@digi/regression/runtime/runtime-roots.ts';
import { pollUntil } from '@digi/test-support';
import { RuntimeEvents } from '@digi/dk-session';

/**
 * Select over USB, restart, boot: the USB `SELECT` command (`dk.select`, what `dk run` and `wb transfer` use) writes the selection record, and the next boot loads exactly
 * those modules. The mailbox path (boot-restart.device.test.ts, full tier for its second half) is another door to the same record.
 * The card holds the modules and the debug module in its store and selects the debug module alone (its log is what shows the loads). After the USB SELECT of the whole set
 * and a restart: the record holds exactly the selected paths in both copies, and the log of the new boot has MOD_LOAD with result 0 for every
 * module of the selection, in the selection's order.
 *  */

/** The set after the debug module: a code-only fixture with no DSP part and no service (as in live.device.test.ts). */
const MODULES = ['test/c-demo'];
const STABLE_BLOCKS = 300;

cardRigs('USB select and restart', { dsp: 'zero', relaxFs: true, roots: RT, symbols: [...CARD_SYMBOLS] }, (h) => {
  test('SELECT over USB writes the selected modules as the record, and the next boot loads them', async () => {
    const debug = h.mod(DEBUG_MODULE);
    const set = MODULES.map((id) => h.mod(id));
    const paths = [debug, ...set].map((m) => m.name);
    const rt = await h.load('select-usb', { modules: [debug, ...set], selection: [debug.name], stableBlocks: STABLE_BLOCKS });
    // the restart comes after the stable period: two short boots in a row start safe mode
    await pollUntil(rt.clock, () => bootInfo(rt.session, h.plan), (info) => info.stable === 1, {
      withinMs: 10_000,
      message: 'the first boot ends its stable period',
    });
    expect(currentRecord(await h.records())?.paths, 'the card selects the debug module alone').toEqual([debug.name]);

    await h.usb(rt, (dk) => dk.select(paths));
    expect(currentRecord(await h.records())?.paths, 'the USB SELECT wrote the selected paths to the record').toEqual(paths);

    const next = await h.restart(rt);
    // the new boot's log is read over the stepped protocol (the rig's daemon is paused)
    await h.usb(next, async (dk) => {
      const events = new RuntimeEvents(dk, dk.clock);
      await events.listen({ fromBoot: true });
      await events.untilModulesActive(paths.length, { withinMs: 120_000, dsp: false });
    });
    expect(currentRecord(await h.records())?.paths, 'the boot kept the record').toEqual(paths);
  });
});
