import { describe, expect, test } from 'vitest';
import { readMemoryCell, runtimeCode, type MemoryLayout } from '../runtime/memory-cell.ts';

const layout: MemoryLayout = {
  guard_bytes: 16,
  cell: { arena_base: 0, arena_len: 4, package_base: 8, package_len: 12, broken: 16, bytes: 20 },
};

/** A guest memory of words by address; an address no word was given for throws like an unmapped read. */
const memory = (words: Record<number, number>) => async (address: number) => {
  const v = words[address];
  if (v === undefined) throw new Error(`unmapped ${address.toString(16)}`);
  return v;
};

describe('readMemoryCell', () => {
  test('reads each word of the cell at its offset from the cell address', async () => {
    const read = memory({
      0x4010_0000: 0x4400_0010,
      0x4010_0004: 524288,
      0x4010_0008: 0x4408_0030,
      0x4010_000c: 327680,
      0x4010_0010: 0,
    });
    expect(await readMemoryCell(read, 0x4010_0000, layout)).toEqual({
      arenaBase: 0x4400_0010,
      arenaLen: 524288,
      packageBase: 0x4408_0030,
      packageLen: 327680,
      broken: 0,
    });
  });

  test('a word with the high bit set stays unsigned', async () => {
    const read = memory({ 100: -1, 104: 0, 108: 0, 112: 0, 116: 3 });
    const cell = await readMemoryCell(read, 100, layout);
    expect([cell.arenaBase, cell.broken]).toEqual([0xffff_ffff, 3]);
  });

  test('an unmapped cell is an error, not zeros', async () => {
    await expect(readMemoryCell(memory({}), 0, layout)).rejects.toThrow(/unmapped/);
  });
});

describe('runtimeCode', () => {
  const cell = { arenaBase: 0x5000_0010, arenaLen: 0x1000, packageBase: 0x5100_0010, packageLen: 0x400, broken: 0 };

  test('is one span per claimed block, each with its guards, so two apart blocks leave the gap out', () => {
    expect(runtimeCode(cell, 16)).toEqual([
      [0x5000_0000, 0x5000_1020],
      [0x5100_0000, 0x5100_0420],
    ]);
  });

  test('keeps two spans that touch when the package block lies directly after the arena (the static layout)', () => {
    // the arena's span ends at 0x5000_1020 with its tail guard; the package block's own head guard starts there, so its block begins one guard later
    const adjacent = { ...cell, packageBase: 0x5000_1030, packageLen: 0x400 };
    expect(runtimeCode(adjacent, 16)).toEqual([
      [0x5000_0000, 0x5000_1020],
      [0x5000_1020, 0x5000_1440],
    ]);
  });

  test('has no span for a block that is not claimed', () => {
    expect(runtimeCode({ ...cell, arenaBase: 0, arenaLen: 0 }, 16)).toEqual([[0x5100_0000, 0x5100_0420]]);
    expect(runtimeCode({ ...cell, arenaBase: 0, arenaLen: 0, packageBase: 0, packageLen: 0 }, 16)).toEqual([]);
  });
});
