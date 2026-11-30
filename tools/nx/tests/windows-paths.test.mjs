// The windows-paths rules: which path components Windows refuses, and the line a failure reports.
import { describe, expect, it } from 'vitest';
import { badPaths, windowsProblem } from '../windows-paths.mjs';

describe('windows paths', () => {
  it('refuses reserved device names with any extension and case', () => {
    for (const name of ['con', 'AUX.rs', 'Nul.tar.gz', 'com1', 'LPT9.txt']) {
      expect(windowsProblem(name)).toBe('reserved device name');
    }
    expect(windowsProblem('com0')).toBeUndefined();
    expect(windowsProblem('console.rs')).toBeUndefined();
  });

  it('refuses a trailing dot or space', () => {
    expect(windowsProblem('a.')).toBe('ends in a dot or a space');
    expect(windowsProblem('a ')).toBe('ends in a dot or a space');
  });

  it('refuses the characters Windows does not allow', () => {
    for (const c of ['<', '>', ':', '"', '|', '?', '*', '\\']) {
      expect(windowsProblem(`a${c}b`)).toBe('character Windows does not allow');
    }
    expect(windowsProblem('a-b_c.d')).toBeUndefined();
  });

  it('reports each bad path once, with the reason of its first bad component', () => {
    expect(badPaths(['ok/file.rs', 'src/aux/x?.rs', 'a:/nul'])).toEqual([
      'src/aux/x?.rs: reserved device name',
      'a:/nul: character Windows does not allow',
    ]);
  });
});
