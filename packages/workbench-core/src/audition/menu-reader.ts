// The rows and the selected row of the menu on top, read by PEEK (finding 168 "Menu rows"). Every vertical menu (SETTINGS, the PROJECT submenu, digikit's own) is a Menu at the
// start of the view object that `ui.view` reports minus 0x38: a vector of `shared_ptr<MenuItem>`, the selected row, and per item a label `std::function`. An item that the
// firmware builds from a text (every SETTINGS row, digikit's rows) keeps a copy-on-write string in the function's heap block; an item whose label function computes the text
// (the PROJECT submenu's rows) has none: its label reads as undefined and only its position is known.
import type { DkSession } from '@digi/dk-session';
import type { MenuLayout } from '../data/workbench-devices';
import { COW_STRING_MAX, readCowString, u32 } from './cow-string.ts';

export interface MenuRows {
  /** The class word of the view the rows were read from. */
  view: number;
  /** One entry per row: its text, or undefined when the row's label is not stored as text. */
  labels: (string | undefined)[];
  /** The selected row, or -1. */
  selected: number;
}

/** The cursor of a long list, read without its labels: three or four PEEKs however many rows there are. */
export interface MenuCursor {
  rows: number;
  /** The selected row, or -1. */
  selected: number;
  /** The id of the selected row (a project list: its slot index, -1 on CREATE NEW), or undefined when no row is selected. */
  id: number | undefined;
}

export interface MenuReader {
  /** The menu on top. A view that is no Menu reads as garbage: the caller checks the class word first. */
  read(): Promise<MenuRows>;
  /** Only the selected row and its id, for the project lists (up to 129 rows). */
  cursor(): Promise<MenuCursor>;
}

/** More rows than any stock menu has: a larger count means the object is no Menu. */
const MAX_ROWS = 64;
/** The project lists hold up to 128 slots and CREATE NEW. */
const MAX_LIST_ROWS = 160;
/** A label is plain printable text. */
const PRINTABLE = /^[\x20-\x7e]+$/;

type ReaderSession = Pick<DkSession, 'peek' | 'viewObserver'>;

export function menuReaderFor(session: ReaderSession, layout: MenuLayout): MenuReader {
  const label = async (item: number): Promise<string | undefined> => {
    try {
      const block = u32(await session.peek(item + layout.itemLabel, 4));
      if (!block) return undefined;
      const text = await readCowString(session, u32(await session.peek(block, 4)));
      return text.length > 0 && text.length < COW_STRING_MAX && PRINTABLE.test(text) ? text : undefined;
    } catch {
      return undefined;
    }
  };
  /** The menu head of the view on top: the item vector and the selected row. */
  const head = async () => {
    const top = (await session.viewObserver())?.snapshot;
    if (!top) throw new Error('The device published no UI view snapshot.');
    const menu = top.object - layout.viewOffset;
    const bytes = await session.peek(menu, Math.max(layout.itemsEnd, layout.selected) + 4);
    const at = (offset: number) => u32(bytes.subarray(offset, offset + 4));
    const begin = at(layout.itemsBegin);
    const end = at(layout.itemsEnd);
    return { top, begin, end, rows: Math.floor((end - begin) / layout.entrySize), selected: at(layout.selected) | 0 };
  };
  return {
    async cursor() {
      const { top, begin, end, rows, selected } = await head();
      if (end < begin || rows > MAX_LIST_ROWS)
        throw new Error(`View ${(top.classId >>> 0).toString(16)} is not a menu (${rows} rows).`);
      if (selected < 0 || selected >= rows) return { rows, selected, id: undefined };
      const item = u32(await session.peek(begin + selected * layout.entrySize, 4));
      return { rows, selected, id: u32(await session.peek(item + layout.itemId, 4)) | 0 };
    },
    async read() {
      const { top, begin, end, rows, selected } = await head();
      if (end < begin || rows > MAX_ROWS)
        throw new Error(`View ${(top.classId >>> 0).toString(16)} is not a menu (${rows} rows).`);
      const entries = rows ? await session.peek(begin, rows * layout.entrySize) : new Uint8Array();
      const labels: (string | undefined)[] = [];
      for (let row = 0; row < rows; row++) labels.push(await label(u32(entries.subarray(row * layout.entrySize))));
      return { view: top.classId, labels, selected };
    },
  };
}
