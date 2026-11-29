// Moves the cursor of the menu on top to a row, closed-loop: it reads the rows and the selected row by PEEK, presses UP or DOWN toward the wanted row and checks after each
// key that the selected row changed. Nothing is pressed from an assumed position (the cursor of a menu is where the user or an earlier flow left it, and a menu may carry rows
// the stock firmware does not: digikit's own entry in SETTINGS). Opening the row (YES) and checking the view that opens belong to the caller.
import { PollTimeout, poll, type Clock } from '@digi/dk-session';
import type { MenuReader, MenuRows } from './menu-reader.ts';

export interface MenuNavigatorDeps {
  menu: MenuReader;
  /** Presses and releases the key, then lets the menu settle. */
  press(key: 'UP' | 'DOWN'): Promise<void>;
  clock: Clock;
}

/** How long a pressed key may take to move the selected row. */
const MOVE_MS = 1500;

const show = (rows: MenuRows) =>
  rows.labels.map((label, row) => `${row === rows.selected ? '>' : ''}${label === undefined ? '?' : label}`).join(', ');

export class MenuNavigator {
  private readonly deps: MenuNavigatorDeps;

  constructor(deps: MenuNavigatorDeps) {
    this.deps = deps;
  }

  /** Selects the row whose text is `label`. Fails, naming `menu` and the rows it shows, when there is none. Returns the row. */
  select(menu: string, label: string): Promise<number> {
    return this.moveTo(menu, (rows) => {
      const row = rows.labels.indexOf(label);
      if (row < 0) throw new Error(`${menu}: no row is labelled "${label}"; the menu shows [${show(rows)}].`);
      return row;
    });
  }

  /** Selects row `row` of a menu whose labels are not stored as text (the PROJECT submenu), after checking that it has `count` rows. */
  selectRow(menu: string, row: number, count: number): Promise<number> {
    return this.moveTo(menu, (rows) => {
      if (rows.labels.length !== count)
        throw new Error(`${menu}: expected ${count} rows, the menu shows ${rows.labels.length} [${show(rows)}].`);
      return row;
    });
  }

  /**
   * Selects the row of a project list whose id is `id` (the slot index; -1 is the CREATE NEW row, after all slots), pressing UP or DOWN toward it and checking after each key
   * that the selected row moved and which id it carries. The cursor's start (the current slot's row, or the first) does not matter. Returns the row.
   */
  async selectId(menu: string, id: number): Promise<number> {
    const { menu: reader, press, clock } = this.deps;
    // CREATE NEW (id -1) is the last row
    const order = (value: number) => (value < 0 ? Number.POSITIVE_INFINITY : value);
    let cursor = await reader.cursor();
    for (let moves = 0; ; moves++) {
      if (cursor.id === id) return cursor.selected;
      if (cursor.id === undefined) throw new Error(`${menu}: no row is selected (${cursor.rows} rows).`);
      if (moves > cursor.rows * 2) throw new Error(`${menu}: the cursor did not reach the row with id ${id}.`);
      const before = cursor.selected;
      const key = order(id) > order(cursor.id) ? 'DOWN' : 'UP';
      await press(key);
      try {
        cursor = await poll(
          clock,
          () => reader.cursor(),
          (next) => next.selected !== before,
          { withinMs: MOVE_MS, message: `${menu}: the cursor did not move` },
        );
      } catch (error) {
        if (!(error instanceof PollTimeout)) throw error;
        throw new Error(
          `${menu}: ${key} did not move the cursor, it stays on row ${before} (id ${cursor.id}) while the row with id ${id} was wanted; the list has ${cursor.rows} rows.`,
        );
      }
    }
  }

  private async moveTo(menu: string, target: (rows: MenuRows) => number): Promise<number> {
    const { menu: reader, press, clock } = this.deps;
    let rows = await reader.read();
    for (let moves = 0; ; moves++) {
      const wanted = target(rows);
      if (rows.selected === wanted) return wanted;
      if (moves > rows.labels.length * 2)
        throw new Error(`${menu}: the cursor did not reach row ${wanted} [${show(rows)}].`);
      const before = rows.selected;
      await press(wanted > before ? 'DOWN' : 'UP');
      try {
        rows = await poll(
          clock,
          () => reader.read(),
          (next) => next.selected !== before,
          { withinMs: MOVE_MS, message: `${menu}: the cursor did not move` },
        );
      } catch (error) {
        if (!(error instanceof PollTimeout)) throw error;
        throw new Error(
          `${menu}: ${wanted > before ? 'DOWN' : 'UP'} did not move the cursor, it stays on row ${before} [${show(rows)}].`,
        );
      }
    }
  }
}
