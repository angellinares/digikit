import { describe, expect, it } from 'vitest';
import { speedLine } from '../wb_speed.mjs';

/** A STATUS body of big-endian words, `words[i]` at word i. */
const status = (words) => {
  const b = Buffer.alloc(4 * (Math.max(...Object.keys(words).map(Number)) + 1));
  for (const [i, v] of Object.entries(words)) b.writeUInt32BE(v, 4 * Number(i));
  return b;
};
const mask = (v) => Buffer.from([0, 0, 0, v]);

describe('speedLine', () => {
  it('reads staging bytes from word 18, ring slots from word 19 and the mask in hex', () => {
    expect(speedLine(status({ 18: 4096, 19: 7 }), mask(0xb))).toBe('speed mask 0xb staging bytes 4096 ring slots 7');
  });

  it('prints ? for a mask the device refused', () => {
    expect(speedLine(status({ 18: 1, 19: 2 }), undefined)).toBe('speed mask ? staging bytes 1 ring slots 2');
  });

  it('prints ? for words a short reply does not carry', () => {
    expect(speedLine(status({ 18: 5 }), mask(0))).toBe('speed mask 0x0 staging bytes 5 ring slots ?');
    expect(speedLine(new Uint8Array(), mask(1))).toBe('speed mask 0x1 staging bytes ? ring slots ?');
  });

  it('does not read a word that is cut off', () => {
    const cut = status({ 18: 9, 19: 9 }).subarray(0, 4 * 19 + 3);
    expect(speedLine(cut, undefined)).toBe('speed mask ? staging bytes 9 ring slots ?');
  });
});
