import { describe, expect, it } from 'vitest';
import { ToolchainError, assemble, expandIncludes, link, type SharcObject } from '../src/toolchain.ts';

describe('sources without text', () => {
  it('are refused by name before patchkit runs', () => {
    const noText = { parcels: 0, symbols: {}, data: {}, dataSymbols: {} } as unknown as SharcObject;
    expect(() => link(noText, 0x1000)).toThrow(ToolchainError);
    expect(() => link(noText, 0x1000)).toThrow(/no text/);
    expect(() => assemble(undefined as unknown as string)).toThrow(/no text/);
    expect(() => expandIncludes(undefined as unknown as string, [])).toThrow(/no text/);
  });
});
