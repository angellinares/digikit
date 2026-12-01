// Nx plugin: the TypeScript inputs of `@digi/web:test-wasm` (apps/web/project.json). They are the import closure of
// apps/web/tests/*.wasm.test.ts (ts-imports.mjs, the walker of the device-test keys), so a new import is an input without a
// hand-kept list, plus the package.json of each workspace package in the closure (its `exports` map decides what an import loads).
import { existsSync, globSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { testImportInputs } from './ts-imports.mjs';

const TESTS = 'apps/web/tests/*.wasm.test.ts';

/** `{workspaceRoot}/…` inputs: the closure of the wasm tests and the package.json of every package it touches. */
export const webWasmImports = (workspaceRoot) => {
  const tests = globSync(TESTS, { cwd: workspaceRoot }).sort();
  const files = testImportInputs(workspaceRoot, { whole: true })(tests);
  const manifests = new Set();
  for (const f of files) {
    const rel = f.replace('{workspaceRoot}/', '');
    const m = /^(packages\/[^/]+|apps\/[^/]+)\//.exec(rel);
    if (m && existsSync(join(workspaceRoot, m[1], 'package.json')))
      manifests.add(`{workspaceRoot}/${m[1]}/package.json`);
  }
  return [...new Set([...files, ...manifests])].sort();
};

export const createNodesV2 = [
  'apps/web/project.json',
  (files, _opts, ctx) =>
    files.map((f) => [
      f,
      { projects: { [dirname(f)]: { namedInputs: { webWasmImports: webWasmImports(ctx.workspaceRoot) } } } },
    ]),
];
