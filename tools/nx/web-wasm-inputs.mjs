// Nx plugin: the TypeScript inputs of `@digi/web:test-wasm` (apps/web/project.json). They are the import closure of
// apps/web/tests/*.wasm.test.ts (ts-imports.mjs, the walker of the device-test keys), so a new import is an input without a
// hand-kept list, plus the package.json of each workspace package in the closure (its `exports` map decides what an import loads).
import { execFileSync } from 'node:child_process';
import { existsSync, globSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { read } from './toml.mjs';
import { packSourceInputs } from './pack-inputs.mjs';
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

/**
 * What `patchkit`'s load_object hashes for a core module (packages/patchkit/src/build/mod.rs): a core module's committed object is used
 * while its `source_sha256` matches the sources, else it is rebuilt from them. So the object sources of every core module, the headers
 * and Cargo crates they reach (the inputs of the `build-objects` targets, packSourceInputs without `own`) are inputs of a test that applies
 * patches. A content module's sources are not: tests that need one load a declared bundle.
 */
export const coreObjectSources = (workspaceRoot) => {
  const byId = new Map();
  for (const file of execFileSync('git', ['ls-files', '**/module.toml'], {
    cwd: workspaceRoot,
    encoding: 'utf8',
  }).split('\n')) {
    if (!file || file.startsWith('sdk/templates/')) continue;
    const doc = read(workspaceRoot, file);
    byId.set(doc.module.id, { file, manifest: doc.module, objects: doc.object ?? [], doc });
  }
  const core = [...byId.values()]
    .filter(({ manifest }) => manifest.category === 'core')
    .map(({ file }) => file)
    .sort();
  // A named input cannot refer to another project's inputs, so a project entry becomes the files of its root.
  const roots = new Map([...byId].map(([id, { file }]) => [id, dirname(file)])); // a module is a project named by its id
  const tracked = (glob) =>
    execFileSync('git', ['ls-files', glob], { cwd: workspaceRoot, encoding: 'utf8' }).split('\n').filter(Boolean);
  for (const file of tracked('**/project.json')) {
    const name = JSON.parse(readFileSync(join(workspaceRoot, file), 'utf8')).name;
    if (name) roots.set(name, dirname(file));
  }
  for (const root of read(workspaceRoot, 'Cargo.toml').workspace?.members ?? [])
    roots.set(read(workspaceRoot, join(root, 'Cargo.toml')).package.name, root);
  return packSourceInputs(workspaceRoot, byId, core).flatMap((input) => {
    if (typeof input === 'string') return [input];
    if (!input.projects) return [];
    return input.projects.map((name) => {
      if (!roots.has(name)) throw new Error(`coreObjectSources: no root for project ${name}`);
      return `{workspaceRoot}/${roots.get(name)}/**/*`;
    });
  });
};

export const createNodesV2 = [
  'apps/web/project.json',
  (files, _opts, ctx) =>
    files.map((f) => [
      f,
      {
        projects: {
          [dirname(f)]: {
            namedInputs: {
              webWasmImports: webWasmImports(ctx.workspaceRoot),
              coreObjectSources: coreObjectSources(ctx.workspaceRoot),
            },
          },
        },
      },
    ]),
];
