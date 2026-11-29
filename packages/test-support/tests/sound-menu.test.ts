import assert from 'node:assert/strict';
import { test } from 'vitest';
import { soundMenuFactsOf } from '../src/sound-menu.ts';

const table = {
  open_key: 'S',
  open_held: 'F',
  next_key: 'D',
  confirm_key: 'Y',
  cancel_key: 'N',
  init_row: 6,
  reset_indices: [4, 8],
  reset_values: [0, 0x4000],
};

test('soundMenuFactsOf: no table gives none; the table pairs each reset index with its default', () => {
  assert.equal(soundMenuFactsOf({}), undefined);
  const facts = soundMenuFactsOf({ ui: { sound_menu: table } });
  assert.deepEqual(facts, {
    openKey: 'S',
    openHeld: 'F',
    nextKey: 'D',
    confirmKey: 'Y',
    cancelKey: 'N',
    initRow: 6,
    resetIndices: [
      { index: 4, value: 0 },
      { index: 8, value: 0x4000 },
    ],
  });
  assert.equal(soundMenuFactsOf({ ui: { sound_menu: { ...table, open_held: undefined } } })!.openHeld, undefined);
});

test('soundMenuFactsOf: lists of different length and a missing key are refused', () => {
  assert.throws(() => soundMenuFactsOf({ ui: { sound_menu: { ...table, reset_values: [0] } } }), /same length/);
  assert.throws(() => soundMenuFactsOf({ ui: { sound_menu: { ...table, confirm_key: '' } } }), /confirm_key/);
});
