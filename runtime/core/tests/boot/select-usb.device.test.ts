import { expect, test } from 'vitest';
import { bootInfo } from '@digi/regression/runtime/guest-mailbox.ts';
import { currentRecord } from '@digi/regression/runtime/card-record.ts';
import { CARD_SYMBOLS } from '@digi/regression/runtime/card-symbols.ts';
import { cardRigs } from '@digi/regression/runtime/card-rig.ts';
import { DEBUG_MODULE } from '@digi/regression/runtime/debug-module.ts';
import { RT } from '@digi/regression/runtime/runtime-roots.ts';
import { pollUntil } from '@digi/test-support';

/**
 * Select over USB, restart, boot: the USB `SELECT` command (`dk.select`, what `dk run` and `wb transfer` use) writes the selection record, and the next boot loads exactly
 * those modules. The mailbox path (boot-restart.device.test.ts, full tier for its second half) is another door to the same record.
 * The card holds the modules and the debug module in its store and selects the debug module alone (its log is what shows the loads). After the USB SELECT of the whole set
 * and a restart: the record holds exactly the selected paths in both copies, and the log of the new boot has MOD_LOAD (and MOD_DSP for a DSP part) with result 0 for every
 * module of the selection, in the selection's order.
 * DSP 'sharc': a module's DSP part is acknowledged only by the SHARC.
 */

/** The set after the debug module: DN2 `test/sine` rides on the DSP of `test/dyn-dn2` (as in boot-restart). */
const MODULES = { dt2: ['test/sine'], dn2: ['test/dyn-dn2', 'test/sine'], st: [] } as const;
const STABLE_BLOCKS = 300;

cardRigs('USB select and restart', { dsp: 'sharc', roots: RT, symbols: [...CARD_SYMBOLS] }, (h) => {
  test('SELECT over USB writes the selected modules as the record, and the next boot loads them', async () => {
    const debug = h.mod(DEBUG_MODULE);
    const set = MODULES[h.device].map((id) => h.mod(id));
    const paths = [debug, ...set].map((m) => m.name);
    const rt = await h.boot(await h.card({ modules: [debug, ...set], selection: [debug.name], stableBlocks: STABLE_BLOCKS }));
    await h.ready();
    // the restart comes after the stable period: two short boots in a row start safe mode
    await pollUntil(rt.clock, () => bootInfo(rt.session, h.plan), (info) => info.stable === 1, {
      withinMs: 10_000,
      message: 'the first boot ends its stable period',
    });
    expect(currentRecord(await h.records())?.paths, 'the card selects the debug module alone').toEqual([debug.name]);

    await h.usb(rt, (dk) => dk.select(paths));
    expect(currentRecord(await h.records())?.paths, 'the USB SELECT wrote the selected paths to the record').toEqual(paths);

    const next = await h.restart(rt);
    const events = await next.listen({ fromBoot: true });
    await events.untilModulesActive(paths.length, { withinMs: 120_000 });
    expect(currentRecord(await h.records())?.paths, 'the boot kept the record').toEqual(paths);
  });
});
