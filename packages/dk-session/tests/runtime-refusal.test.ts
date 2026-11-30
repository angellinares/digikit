// The E_CONTRACT text (src/runtime-refusal.ts): the runtime word named only when it fails the runtime's rule, a neutral reason otherwise.
import { expect, test } from 'vitest';
import { contractRefusal } from '../src/runtime-refusal.ts';
import { readRuntimeWord, runtimeAccepts } from '../src/module-header.ts';

const word = (a: number, b: number, c: number) => (a << 16) | (b << 8) | c;

test('a module of an older minor says rebuild, with both versions', () => {
  expect(contractRefusal({ built: word(0, 13, 5), device: word(0, 14, 1) })).toBe(
    'built for runtime 0.13.5, device runs 0.14.1: rebuild the module',
  );
});

test('a module of a newer minor says update the device, and the trace flag is no part of the version', () => {
  expect(contractRefusal({ built: (word(0, 15, 0) | 0x80000000) >>> 0, device: word(0, 14, 1) })).toBe(
    'built for runtime 0.15.0, device runs 0.14.1: update the device runtime',
  );
});

test('the same minor with a higher patch: the module is newer, update the device', () => {
  expect(contractRefusal({ built: word(0, 14, 2), device: word(0, 14, 1) })).toBe(
    'built for runtime 0.14.2, device runs 0.14.1: update the device runtime',
  );
});

test('a word the runtime accepts names no versions: another cause refused it', () => {
  const why = contractRefusal({ built: word(0, 14, 1), device: word(0, 14, 3) });
  expect(why).toContain('needed service or the module');
  expect(why).not.toContain('rebuild');
  expect(why).not.toContain('update the device');
});

test('an unreadable header gets its own reason', () => {
  expect(contractRefusal(undefined)).toContain('header could not be read');
});

test('the runtime rule: 0 needs nothing, a lower patch is fine, another minor or major is not', () => {
  expect(runtimeAccepts(word(0, 14, 1), 0)).toBe(true);
  expect(runtimeAccepts(word(0, 14, 1), word(0, 14, 0))).toBe(true);
  expect(runtimeAccepts(word(0, 14, 1), word(0, 14, 2))).toBe(false);
  expect(runtimeAccepts(word(0, 14, 1), word(0, 13, 1))).toBe(false);
  expect(runtimeAccepts(word(1, 14, 1), word(0, 14, 1))).toBe(false);
});

test('the header word: version and trace flag, none in a short header', () => {
  const head = new Uint8Array(0x34);
  new DataView(head.buffer).setUint32(0x30, (word(0, 14, 1) | 0x80000000) >>> 0);
  expect(readRuntimeWord(head)).toEqual({ version: word(0, 14, 1), trace: true });
  expect(readRuntimeWord(head.subarray(0, 0x33))).toBeUndefined();
});
