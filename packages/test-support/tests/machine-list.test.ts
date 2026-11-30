import assert from 'node:assert/strict';
import { test } from 'vitest';
import { confirming, machineListFactsOf, readMachineListState } from '../src/machine-list.ts';

const table = {
  vptr: 0x1000,
  type_off: 8,
  open_type_off: 4,
  track_off: 0,
  selected_off: 12,
  items_begin_off: 16,
  items_end_off: 20,
  open_key: 'A',
  open_held: 'H',
  prev_key: 'U',
  next_key: 'D',
  confirm_key: 'Y',
  cancel_key: 'N',
};

test('machineListFactsOf: no table gives none; the table gives offsets and key names; open_held is optional', () => {
  assert.equal(machineListFactsOf({ ui: { brain_ptr: 1 } }), undefined);
  assert.equal(machineListFactsOf({}), undefined);
  const facts = machineListFactsOf({ ui: { machine_list: table } });
  assert.deepEqual(facts, {
    vptr: 0x1000,
    typeOff: 8,
    openTypeOff: 4,
    trackOff: 0,
    selectedOff: 12,
    itemsBeginOff: 16,
    itemsEndOff: 20,
    openKey: 'A',
    openHeld: 'H',
    prevKey: 'U',
    nextKey: 'D',
    confirmKey: 'Y',
    cancelKey: 'N',
  });
  const { open_held: _, ...bare } = table;
  assert.equal(machineListFactsOf({ ui: { machine_list: bare } })?.openHeld, undefined);
});

test('machineListFactsOf: a missing offset or key name is refused with the table named', () => {
  const { type_off: _, ...noOff } = table;
  assert.throws(
    () => machineListFactsOf({ ui: { machine_list: noOff } }, 'f.toml'),
    /f\.toml \[ui\.machine_list\]: type_off/,
  );
  assert.throws(
    () => machineListFactsOf({ ui: { machine_list: { ...table, open_key: 3 } } }),
    /open_key must be a key name/,
  );
});

test('readMachineListState reads the words of the view (signed) and confirming compares the cursor type with the opening type', async () => {
  const facts = machineListFactsOf({ ui: { machine_list: table } })!;
  const mem = new Uint8Array(0x40);
  const dv = new DataView(mem.buffer);
  dv.setInt32(0x10 + 0, 3); // track
  dv.setInt32(0x10 + 4, 7); // opening type
  dv.setInt32(0x10 + 8, -1); // cursor type
  dv.setInt32(0x10 + 12, 2); // menu cursor
  dv.setInt32(0x10 + 16, 0x1000); // items begin
  dv.setInt32(0x10 + 20, 0x1000 + 5 * 8); // items end: five rows
  const state = await readMachineListState(async (a, n) => mem.slice(a, a + n), facts, 0x10);
  assert.deepEqual(state, { track: 3, openType: 7, type: -1, selected: 2, rows: 5 });
  assert.equal(confirming(state), true);
  assert.equal(confirming({ ...state, type: 7 }), false);
});
