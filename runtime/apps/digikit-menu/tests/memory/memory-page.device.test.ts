import { expect, test } from 'vitest';
import { cardRigs } from '@digi/regression/runtime/card-rig.ts';
import { RT } from '@digi/regression/runtime/runtime-roots.ts';
import { openDigikitMenu } from '@digi/regression/runtime/flows/menu.ts';
import { packageSymbol } from '@digi/regression/runtime/runtime-plan.ts';
import { pollUntil } from '@digi/test-support';
import { memoryRows } from './memory-rows.ts';

/**
 * SETTINGS > DIGIKIT > MEMORY on a boot that loaded a machine: the rows the menu kept in `MENU_MEM` / `MENU_MEM_N` of the host directory equal the rows computed from the
 * CAPACITY reply of the same boot (so the DSP percent is the same figure, rounded the same way), and MACH and PARAM show the loaded machine.
 * The formatting of one row is the menu's own C code; the firmware shows the CAPACITY figures the runtime holds and the loaded machine's rows.
 */

cardRigs('MEMORY page', { dsp: 'sharc', roots: [...RT, 'core/ui'] }, (rig) => {
  test('the rows equal the CAPACITY reply of the same boot, and MACH and PARAM show the loaded machine', async () => {
    await rig.first();
    const sine = rig.mod('test/sine');
    const rt = await rig.load('memory-page', { modules: [sine], selection: [sine.name] });
    const { session, ui } = rt;
    const capacity = () => rig.usb(rt, (dk) => dk.capacity());
    await pollUntil(rt.clock, capacity, (c) => (c['MACHINE_ROWS']?.used ?? 0) >= 1, {
      withinMs: 60_000,
      message: 'the machine of the selection is loaded',
    });

    const at = (symbol: 'MENU_MEM' | 'MENU_MEM_N') => packageSymbol(session, rig.plan, symbol);
    const count = async () => (await session.client.memPeek(await at('MENU_MEM_N')))! >>> 0;
    const rows = async () => {
      const base = await at('MENU_MEM');
      const out: string[] = [];
      for (let i = 0, n = await count(); i < n; i++) {
        const bytes = Buffer.alloc(24);
        for (let k = 0; k < 24; k += 4) bytes.writeUInt32BE((await session.client.memPeek(base + 24 * i + k))! >>> 0, k);
        out.push(bytes.toString('latin1').split('\0')[0]!);
      }
      return out;
    };

    // SETTINGS > DIGIKIT, then MEMORY (the third row)
    await openDigikitMenu(rt);
    for (let i = 0; i < 2; i++) await ui.tap('DOWN', { until: { drained: true } });
    await ui.tap('YES', { until: { state: count, done: (n) => n > 0, withinMs: 30_000, what: 'MEMORY rows' } });

    const cap = await capacity();
    const got = await rows();
    expect(got, 'the page rows equal the rows of the CAPACITY reply').toEqual(memoryRows(cap));
    expect(got.some((r) => r.startsWith('DSP   ')), 'the DSP row is on the page').toBe(true);
    for (const [label, kind] of [['MACH', 'MACHINE_ROWS'], ['PARAM', 'PARAM_ROWS']] as const) {
      const used = cap[kind]!.used;
      expect(used, `${kind} counts the loaded machine`).toBeGreaterThanOrEqual(1);
      expect(got.some((r) => r.startsWith(`${label} `) && r.includes(` ${used}/`)), `the ${label} row shows ${used}`).toBe(true);
    }
  });
});
