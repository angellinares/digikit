// The E_CONTRACT text (src/runtime-refusal.ts): both versions named, the direction of the fix said.
import { expect, test } from 'vitest';
import { contractRefusal } from '../src/runtime-refusal.ts';

const word = (a: number, b: number, c: number) => (a << 16) | (b << 8) | c;

test('a module of an older minor says rebuild, with both versions', () => {
  expect(contractRefusal({ built: word(0, 13, 5), device: word(0, 14, 1) })).toBe(
    'built for runtime 0.13.5, device runs 0.14.1: rebuild the module',
  );
});

test('a module of a newer runtime says update the device, and the trace flag is no part of the version', () => {
  expect(contractRefusal({ built: (word(0, 15, 0) | 0x80000000) >>> 0, device: word(0, 14, 1) })).toBe(
    'built for runtime 0.15.0, device runs 0.14.1: update the device runtime',
  );
});

test('a higher patch of the same minor says update the device', () => {
  expect(contractRefusal({ built: word(0, 14, 2), device: word(0, 14, 1) })).toContain('update the device runtime');
});
