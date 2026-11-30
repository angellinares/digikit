// The proof of the cache-key guards: the audit comparison on synthetic inputs, the artifact-reader lint rule, and the declared-artifact list of a
// device-test target (the one the undeclared-artifact guard of tests/regression/runtime/declared-artifacts.ts checks).
import { describe, expect, it } from 'vitest';
import { artifactReaderProblems } from '../check-artifact-readers.mjs';
import { declaredArtifacts } from '../device-test-keys.mjs';
import { uncovered } from '../read-audit.mjs';

const inputs = {
  files: ['sdk/sdk.toml', 'tests/regression/runtime/fixtures.ts', 'modules/a/b/src/x.c'],
  depOutputs: ['dist/modules/dev/gain.dkm'],
};

describe('read audit comparison', () => {
  it('accepts a read the key holds, a dependent output, and ignored paths', () => {
    const audit = {
      reads: ['sdk/sdk.toml', 'dist/modules/dev/gain.dkm', 'out/runs/x.bin', 'node_modules/.pnpm/a/b.js'],
      modules: ['tests/regression/runtime/fixtures.ts'],
    };
    expect(uncovered(audit, inputs)).toEqual({ reads: [], modules: [] });
  });

  it('accepts a directory listing with an input below it', () => {
    expect(uncovered({ reads: ['modules/a/b/'], modules: [] }, inputs).reads).toEqual([]);
  });

  it('reports a read and a module the key does not hold', () => {
    const audit = {
      reads: ['dist/modules/dev/sine.dkm', 'sdk/sdk.toml', 'devices/other/'],
      modules: ['tests/regression/runtime/synth.ts'],
    };
    expect(uncovered(audit, inputs)).toEqual({
      reads: ['devices/other/', 'dist/modules/dev/sine.dkm'],
      modules: ['tests/regression/runtime/synth.ts'],
    });
  });
});

describe('artifact reader lint rule', () => {
  it('flags a direct read of dist/modules and ports, and DIGI_RUNTIME_MODULES, but not comments', () => {
    const text = [
      "const f = path.join(repoRoot(), 'dist/modules/dev/x.dkm');",
      "const p = path.join(root, 'dist/ports-test', leaf);",
      'const d = process.env.DIGI_RUNTIME_MODULES;',
      '// dist/modules is read by moduleArtifact',
      "const ok = path.join(root, 'dist/bytes/images-dev.sha256');",
    ].join('\n');
    expect(artifactReaderProblems('t.ts', text).map((p) => p.split(':')[1])).toEqual(['1', '2', '3']);
  });
});

describe('declared artifacts of a target', () => {
  const recs = [{ modules: ['core/services/fx', 'digikit/debug'], aliases: { 'test/alias': {} } }];
  const opts = { narrow: true, services: new Set(['fx']), moduleId: 'machine/a/own', subjects: [], subjectRoots: {} };

  it('names every loaded pack and the port files of a service for a narrow key', () => {
    expect(declaredArtifacts(recs, true, opts)).toBe('pack:alias,pack:debug,pack:fx,pack:own,port,port-test');
  });

  it('omits the own pack when the project is not uploadable and ports without a service', () => {
    expect(declaredArtifacts([{ modules: ['digikit/debug'] }], false, opts)).toBe('pack:debug');
  });

  it('declares everything for a full or merge key', () => {
    expect(declaredArtifacts(recs, true, { ...opts, narrow: false })).toBe('*');
  });

  it('adds the subject pack of a test-only project', () => {
    const subjects = { ...opts, subjects: ['core/lfo'], subjectRoots: { 'core/lfo': { pack: true } } };
    expect(declaredArtifacts([], false, subjects)).toBe('pack:lfo');
  });
});
