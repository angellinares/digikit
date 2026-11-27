import assert from 'node:assert/strict';
import { test } from 'vitest';
import { registry } from '@digi/devices/node';
import { button } from '../src/keys.ts';

// The key names that the device tests press (grep of `ui.tap`, `ui.chord`, `held:` and `button(` in modules/, services/ and
// tests/regression/runtime).
const ALL = [
  ...'YES NO UP DOWN LEFT RIGHT FUNC TRK SETTINGS FX FLTR AMP RECORD PLAY STOP'.split(' '),
  'PTN',
  'SRC',
  'SYN',
  'PUSH D',
  ...[1, 2, 3, 10, 16].map((n) => `TRIG ${n}`),
];
// PRESET and MOD are the keys of the Digitakt II and Digitone II panels that the Syntakt does not have.
const ONLY_WITH_PRESET_KEY = ['PRESET', 'MOD'];

test('every key name the device tests press resolves on each device', () => {
  for (const id of registry().ids) {
    for (const name of [
      ...ALL,
      ...(registry().get(id).panelKeys.find('PRESET') === undefined ? [] : ONLY_WITH_PRESET_KEY),
    ]) {
      assert.doesNotThrow(() => button(name, id), `${id}: ${name}`);
    }
  }
});

test('the harness resolves each label and alias of a device to the code of its key table', () => {
  for (const device of registry().devices) {
    for (const key of device.panelKeys.keys)
      assert.equal(button(key.label, device.id), key.code, `${device.id} ${key.label}`);
    assert.equal(button('PUSH D', device.id), device.panelKeys.code('ENCODER D push'), device.id);
  }
});
