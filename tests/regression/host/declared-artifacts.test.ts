// The undeclared-artifact guard: with DIGI_DECLARED_ARTIFACTS set (an Nx task), a helper that loads an artifact the task did not declare throws,
// naming the artifact and the record; without it (a hand run) nothing is checked.
import { describe, expect, it } from 'vitest';
import { requireDeclared } from '../runtime/declared-artifacts.ts';

const env = (declared?: string): NodeJS.ProcessEnv => ({
  ...(declared === undefined ? {} : { DIGI_DECLARED_ARTIFACTS: declared }),
  DIGI_DECLARED_RECORD: 'the record of core/foo/project.json',
});

describe('requireDeclared', () => {
  it('passes a declared pack and port file', () => {
    expect(() => requireDeclared('pack', 'gain', env('pack:gain,port'))).not.toThrow();
    expect(() => requireDeclared('port', '', env('pack:gain,port'))).not.toThrow();
  });

  it('passes everything for a wildcard declaration', () => {
    expect(() => requireDeclared('pack', 'anything', env('*'))).not.toThrow();
    expect(() => requireDeclared('port-test', '', env('*'))).not.toThrow();
  });

  it('throws for an undeclared pack, naming the artifact and the record', () => {
    expect(() => requireDeclared('pack', 'sine', env('pack:gain'))).toThrow(
      /undeclared artifact pack:sine.*"sine".*record of core\/foo\/project\.json/s,
    );
  });

  it('throws for a port file when none is declared, even with an empty list', () => {
    expect(() => requireDeclared('port', '', env('pack:gain'))).toThrow(/undeclared artifact port/);
    expect(() => requireDeclared('pack', 'gain', env(''))).toThrow(/undeclared artifact pack:gain/);
  });

  it('does nothing when the variable is absent', () => {
    expect(() => requireDeclared('pack', 'sine', env())).not.toThrow();
    expect(() => requireDeclared('port-test', '', env())).not.toThrow();
  });
});
