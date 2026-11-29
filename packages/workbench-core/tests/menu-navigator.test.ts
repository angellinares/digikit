import { describe, expect, it } from 'vitest';
import { MenuNavigator } from '../src/audition/menu-navigator.ts';
import { menuReaderFor, type MenuRows } from '../src/audition/menu-reader.ts';
import type { MenuLayout } from '../src/data/workbench-devices';

/** A menu that stands in for the device: `moves` says which presses take effect (`false`: the key is lost). */
function menu(labels: (string | undefined)[], selected: number, moves: (key: string) => boolean = () => true) {
  let t = 0;
  const state = { selected, pressed: [] as string[] };
  const nav = new MenuNavigator({
    menu: { read: async (): Promise<MenuRows> => ({ view: 1, labels, selected: state.selected }) },
    press: async (key) => {
      state.pressed.push(key);
      if (moves(key))
        state.selected = Math.min(labels.length - 1, Math.max(0, state.selected + (key === 'UP' ? -1 : 1)));
    },
    clock: { now: async () => t, pause: async (ms) => void (t += ms) },
  });
  return { nav, state };
}

describe('MenuNavigator', () => {
  it('finds PROJECT below an inserted DIGIKIT row, from wherever the cursor was left', async () => {
    const rows = ['DIGIKIT', 'PROJECT', 'SONG', 'PATTERN'];
    const above = menu(rows, 0);
    expect(await above.nav.select('SETTINGS', 'PROJECT')).toBe(1);
    expect(above.state.pressed).toEqual(['DOWN']);
    const below = menu(rows, 3);
    await below.nav.select('SETTINGS', 'PROJECT');
    expect(below.state.pressed).toEqual(['UP', 'UP']);
    const there = menu(rows, 1);
    await there.nav.select('SETTINGS', 'PROJECT');
    expect(there.state.pressed).toEqual([]);
  });

  it('refuses when the label is absent, names the menu and the rows, and presses nothing', async () => {
    const m = menu(['DIGIKIT', 'SONG', undefined], 1);
    await expect(m.nav.select('SETTINGS', 'PROJECT')).rejects.toThrow(
      'SETTINGS: no row is labelled "PROJECT"; the menu shows [DIGIKIT, >SONG, ?].',
    );
    expect(m.state.pressed).toEqual([]);
  });

  it('stops when a key has no observed effect', async () => {
    const m = menu(['DIGIKIT', 'PROJECT'], 0, () => false);
    await expect(m.nav.select('SETTINGS', 'PROJECT')).rejects.toThrow(
      /SETTINGS: DOWN did not move the cursor, it stays on row 0 \[>DIGIKIT, PROJECT\]/,
    );
    expect(m.state.pressed).toEqual(['DOWN']);
  });

  it('selects a row of a menu without text labels by position, and refuses a menu of another size', async () => {
    const m = menu([undefined, undefined, undefined], 2);
    expect(await m.nav.selectRow('PROJECT', 0, 3)).toBe(0);
    expect(m.state.pressed).toEqual(['UP', 'UP']);
    const other = menu([undefined, undefined], 0);
    await expect(other.nav.selectRow('PROJECT', 1, 3)).rejects.toThrow(/expected 3 rows, the menu shows 2/);
    expect(other.state.pressed).toEqual([]);
  });
});

describe('menuReaderFor', () => {
  const layout: MenuLayout = {
    viewOffset: 0x38,
    itemsBegin: 4,
    itemsEnd: 8,
    selected: 0x10,
    entrySize: 8,
    itemLabel: 0xc,
  };
  const be = (value: number) => [value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255];

  /** Memory with a menu at 0x1000 (view object at 0x1038) holding labelled items; an item with `undefined` has a label block that is no string. */
  function memory(labels: (string | undefined)[], selected: number) {
    const mem = new Map<number, number>();
    const put = (at: number, bytes: number[]) => bytes.forEach((b, i) => mem.set(at + i, b));
    const entries = 0x2000;
    put(0x1004, be(entries));
    put(0x1008, be(entries + labels.length * 8));
    put(0x1010, be(selected));
    labels.forEach((label, row) => {
      const item = 0x3000 + row * 0x100;
      const block = item + 0x80;
      const chars = item + 0x90;
      put(entries + row * 8, be(item));
      put(item + 0xc, be(block));
      put(block, be(label === undefined ? 0 : chars));
      if (label !== undefined) {
        put(chars - 0xc, be(label.length));
        put(
          chars,
          [...label].map((c) => c.charCodeAt(0)),
        );
      }
    });
    return {
      peek: async (addr: number, length: number) => Uint8Array.from({ length }, (_, i) => mem.get(addr + i) ?? 0),
      viewObserver: async () => ({ snapshot: { classId: 0x4242, object: 0x1038 } }),
    } as unknown as Parameters<typeof menuReaderFor>[0];
  }

  it('reads the labels and the selected row; a row whose label is no text reads undefined', async () => {
    const rows = await menuReaderFor(memory(['DIGIKIT', 'PROJECT', undefined], 1), layout).read();
    expect(rows).toEqual({ view: 0x4242, labels: ['DIGIKIT', 'PROJECT', undefined], selected: 1 });
  });

  it('reads no selection as -1', async () => {
    const rows = await menuReaderFor(memory(['A'], -1), layout).read();
    expect(rows.selected).toBe(-1);
  });
});
