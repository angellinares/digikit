import { be32 } from '@digi/dk-session';
import { expect, test } from 'vitest';
import { currentRecord } from '@digi/regression/runtime/card-record.ts';
import { CARD_SYMBOLS } from '@digi/regression/runtime/card-symbols.ts';
import { cardRigs } from '@digi/regression/runtime/card-rig.ts';
import { RT } from '@digi/regression/runtime/runtime-roots.ts';
import { rootsOf } from '@digi/regression/runtime/image-roots.ts';
import { safeFrame } from '@digi/regression/runtime/intro-frame.ts';
import { intro, lastFrame, SAFE_COUNTER, SAFE_KEY, spec, valid } from './bootscreen-support.ts';

/** tools/bootscreen, safe mode (see bootscreen.device.test.ts): by the REC key and by the boot counter after resets from the intro callback. */

cardRigs(
  'boot screen with REC held',
  { dsp: 'sharc',
    relaxFs: true,
    roots: rootsOf('ib'), // the image with the intro adapter: the safe-mode frame replaces its black intro
    symbols: CARD_SYMBOLS,
    startEmpty: true,
    initialButtons: [{ key: 'RECORD', down: true }],
    initial: () => ({ modules: [], selection: [] }),
  },
  (h) => {
    test(
      'REC held from cold with a valid file: safe mode by key, the module is not loaded, the safe-mode frame replaces the black intro',
      async () => {
        // not `h.load`: it waits for the runtime UI, which a boot in safe mode by key does not reach
        await h.boot(await h.card(spec(h, { name: 'test.dkbs', file: valid })));
        const info = await h.ready(true);
        expect(info).toMatchObject({ safe: 1, reason: SAFE_KEY, loaded: 0 });
        const shown = await intro(h);
        expect(shown.equals(safeFrame('key')), 'the SAFE MODE / REC HELD frame').toBe(true);
        expect(shown.equals(lastFrame), 'not the module frame').toBe(false);
      },
    );
  },
);

// The plain runtime image has no intro adapter: REC held still gives safe mode by key with no module loaded, and the stock intro runs.
cardRigs(
  'boot screen with REC held, plain runtime',
  {
    dsp: 'sharc',
    relaxFs: true,
    roots: RT,
    symbols: CARD_SYMBOLS,
    startEmpty: true,
    initialButtons: [{ key: 'RECORD', down: true }],
    initial: () => ({ modules: [], selection: [] }),
  },
  (h) => {
    test('REC held from cold with a valid file on the plain runtime: safe mode by key, the module is not loaded, the stock intro runs', async () => {
      await h.boot(await h.card(spec(h, { name: 'test.dkbs', file: valid })));
      const info = await h.ready(true);
      expect(info).toMatchObject({ safe: 1, reason: SAFE_KEY, loaded: 0 });
      expect((await intro(h)).equals(lastFrame), 'not the module frame').toBe(false);
    });
  },
);

// Why a halted boot is safe to repeat: the boot counter is raised and written before any module code runs (`dkrt_boot` in boot.rs: the `update` call after the
// safe-mode checks, before `loader::EARLY = true` and the first load). A halted boot is not read back (the harness has no halted state to read). The chain
// below proves that the write survives: boots 1 and 2 reset from the intro callback and boot 3 is safe mode by counter, from one card state carried through
// the resets, so a user's power cycles after a halt see the same state.
cardRigs(
  'boot screen reset',
  { relaxFs: true, roots: RT, symbols: CARD_SYMBOLS },
  (h) => {
    test(
      'a reset from the intro callback reaches safe mode on boot 3',
      async () => {
        const reset = h.mod('test/dyn-crash', 'intro-reset');
        // delay 0, mode 2 (reset), place 2 (the intro frame callback); without the cfg file no boot resets and the counter assert below fails
        const cfg = h.cfg('crash-after.bin', Buffer.concat([be32(0), Buffer.from([2, 2])]));
        await h.boot(await h.card({ modules: [reset, cfg], selection: [reset.name] }));
        const info = await h.ready(true);
        console.log(`RESETCHAIN ${h.device} ${JSON.stringify(info)}`);
        expect(info, 'the third boot is safe mode by counter').toMatchObject({ safe: 1, reason: SAFE_COUNTER, counter: 2, loaded: 0 });
        // the harness consumes the cpu.reset events during the boot: the two resets show as the record's two writes (seq 1, then one per raised counter)
        expect(info.seq, 'two raised counters before the safe boot').toBe(3);
        const raw = await intro(h);
        expect(raw.length).toBe(1024);
        expect(raw.equals(lastFrame), 'the stock intro, not a module frame').toBe(false);
        expect(currentRecord(await h.records())?.paths, 'selection kept').toEqual([reset.name]);
      },
    );
  },
);
