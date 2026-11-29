import { describe, expect, test } from 'vitest';
import type { MachineListFacts } from '@digi/test-support';
import { installedPeerSlot, openMachineList, viewChanged, type ViewWatch } from '../runtime/machine-list.ts';
import type { Until } from '../runtime/ui.ts';

// The helper steps against a fake firmware: a list view of rows with stock types, key handling like the real handler (cursor keys step, confirm and cancel close the view)
// and VIEW_CHANGED events that the fake delivers to `viewChanged`'s predicate. No emulator and no time.
const LIST = 0x4000;
const MAIN = 0x1000;
const facts: MachineListFacts = {
  vptr: 0xc0de,
  typeOff: 8,
  openTypeOff: 4,
  trackOff: 0,
  selectedOff: 12,
  itemsBeginOff: 16,
  itemsEndOff: 20,
  openKey: 'OPEN',
  openHeld: 'HOLD',
  prevKey: 'UP',
  nextKey: 'DOWN',
  confirmKey: 'YES',
  cancelKey: 'NO',
};
const ROWS = [10, 11, 12, 20];
const GENERATION = 7;

const ITEMS = 0x8000;
const ITEM_OBJECTS = 0x9000;
const RUNTIME_ID = 0x2d;

function fake(opts: { startRow?: number; track?: number; runtimeRow?: boolean; shellReads?: number } = {}) {
  let shellReads = opts.shellReads ?? 0;
  const rows = ROWS.length + (opts.runtimeRow ? 1 : 0);
  let top = MAIN;
  let row = opts.startRow ?? 1;
  let openType = ROWS[row]!;
  const track = opts.track ?? 2;
  const taps: string[] = [];
  const announce = (until: Until, oldView: number, view: number, oldClass: number, classId: number) => {
    if (!('event' in until)) return;
    const ok = until.match?.({ args: [oldView, view, oldClass, classId, GENERATION] } as never);
    if (!ok) throw new Error(`waited for a VIEW_CHANGED that did not come (${oldView} -> ${view})`);
  };
  const rt = {
    session: {
      options: { device: 'x' },
      client: {
        memPeek: async (addr: number) => {
          const off = addr - LIST;
          if (off === facts.trackOff) return track;
          if (off === facts.openTypeOff) return openType;
          if (off === facts.typeOff) return ROWS[row] ?? -1;
          if (off === facts.selectedOff) return row;
          if (off === facts.itemsBeginOff) return ITEMS;
          if (off === facts.itemsEndOff) return ITEMS + 8 * rows;
          if (addr >= ITEMS && addr < ITEMS + 8 * rows) return ITEM_OBJECTS + 0x60 * ((addr - ITEMS) / 8);
          if (addr >= ITEM_OBJECTS && (addr - ITEM_OBJECTS) % 0x60 === 4) {
            const i = (addr - ITEM_OBJECTS - 4) / 0x60;
            return i === ROWS.length ? RUNTIME_ID : ROWS[i]!;
          }
          return 0;
        },
      },
    },
    ui: {
      tap: async (key: string, o: { until: Until; held?: string }) => {
        taps.push(o.held ? `${o.held}+${key}` : key);
        if (key === 'TRIG 3') return;
        if (key === facts.openKey && top === MAIN) {
          expect(o.held).toBe('HOLD');
          top = LIST;
          openType = ROWS[row]!;
          announce(o.until, MAIN, LIST, 1, facts.vptr);
        } else if (top === LIST && key === facts.nextKey) row = Math.min(row + 1, rows - 1);
        else if (top === LIST && key === facts.prevKey) row = Math.max(row - 1, 0);
        else if (top === LIST && (key === facts.confirmKey || key === facts.cancelKey)) {
          top = MAIN;
          announce(o.until, LIST, MAIN, facts.vptr, 1);
        }
      },
      wait: async (u: Until) => {
        if (!('state' in u)) return;
        for (let i = 0; i < 20 && !u.done(await u.state()); i++);
        expect(u.done(await u.state())).toBe(true);
      },
    },
    clock: {},
  };
  const watch: ViewWatch = {
    generation: GENERATION,
    current: async () =>
      top === LIST && shellReads-- > 0
        ? { object: 0x2000, classId: 2 }
        : { object: top, classId: top === LIST ? facts.vptr : 1 },
  };
  return { rt: rt as never, watch, taps, now: () => ROWS[row]! };
}

describe('machine list navigation', () => {
  test('opens on the track, moves by presses, waits for the confirm bar and confirms with a view change', async () => {
    const f = fake();
    const list = await openMachineList(f.rt, f.watch, 2, facts);
    expect(list.view).toBe(LIST);
    expect(f.taps).toEqual(['TRIG 3', 'HOLD+OPEN']);
    expect(await list.moveBy(2)).toBe(20);
    expect(await list.waitConfirm()).toEqual({ track: 2, openType: 11, type: 20, selected: 3, rows: 4 });
    expect(await list.confirm()).toBe(20);
    expect(f.taps.slice(-1)).toEqual(['YES']);
  });

  test('moveToType looks the other way at the end of the list and refuses a type that is not there', async () => {
    const f = fake({ startRow: 3 });
    const list = await openMachineList(f.rt, f.watch, 2, facts);
    expect(await list.moveToType(10)).toBe(10);
    await expect(list.moveToType(99)).rejects.toThrow(/not in the list/);
  });

  test('moveToRuntimeRow walks the cursor down to the appended row and the confirm waits on the view change', async () => {
    const f = fake({ runtimeRow: true });
    const list = await openMachineList(f.rt, f.watch, 2, facts);
    await list.moveToRuntimeRow();
    expect((await list.state()).selected).toBe(ROWS.length);
    expect(f.taps.filter((k) => k === 'DOWN')).toHaveLength(ROWS.length - 1);
    await list.confirm();
    expect((await f.watch.current()).object).toBe(MAIN);
  });

  test('moveToRuntimeRow refuses a list without the digikit row', async () => {
    const f = fake();
    const list = await openMachineList(f.rt, f.watch, 2, facts);
    await expect(list.moveToRuntimeRow()).rejects.toThrow(/offers no digikit row/);
  });

  test('moveBy names the end of the list when a press does not move the cursor', async () => {
    const f = fake({ startRow: 0 });
    const list = await openMachineList(f.rt, f.watch, 2, facts);
    await expect(list.moveBy(-1)).rejects.toThrow(/stopped after 0 of 1/);
  });

  test('an open list for another track is refused', async () => {
    const f = fake({ track: 5 });
    await expect(openMachineList(f.rt, f.watch, 2, facts)).rejects.toThrow(/edits track 5, not the selected track 2/);
  });

  test('the list fields are read only once the top view is the list, not the popup shell before it', async () => {
    const f = fake({ shellReads: 3 });
    const list = await openMachineList(f.rt, f.watch, 2, facts);
    expect(list.view).toBe(LIST);
  });

  test('cancel closes the list with the NO key', async () => {
    const f = fake();
    const list = await openMachineList(f.rt, f.watch, 2, facts);
    await list.moveBy(1);
    await list.cancel();
    expect(f.taps.slice(-1)).toEqual(['NO']);
    expect((await f.watch.current()).object).toBe(MAIN);
  });

  test('viewChanged matches only the watched generation', () => {
    const until = viewChanged({ generation: 3 }, (c) => c.view === 9) as { match: (e: never) => boolean };
    expect(until.match({ args: [1, 9, 0, 0, 3] } as never)).toBe(true);
    expect(until.match({ args: [1, 9, 0, 0, 4] } as never)).toBe(false);
    expect(until.match({ args: [1, 8, 0, 0, 3] } as never)).toBe(false);
  });
});

describe('installedPeerSlot', () => {
  test('the slot is the bit that appeared in voiceTypes, 1 based', () => {
    expect(installedPeerSlot(0, 0b1)).toBe(1);
    expect(installedPeerSlot(0b1, 0b101)).toBe(3);
    expect(installedPeerSlot(0, 0x8000_0000)).toBe(32);
  });
  test('no new bit or several new bits throw', () => {
    expect(() => installedPeerSlot(0b1, 0b1)).toThrow(/exactly one/);
    expect(() => installedPeerSlot(0, 0b110)).toThrow(/exactly one/);
  });
});
