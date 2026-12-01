// @vitest-environment happy-dom
// The page of an imported module end to end on the real pieces: the `.dkmod` of test/settings-a (its `dkmod-export` target: the module's files and
// the page bundle of its `page-bundle` target), read by patchkit.wasm, checked and loaded by the imported page loader, mounted with a memory
// ModuleChannel. Only the browser's object URL and `import()` are replaced (a file under out/ (ignored): Vite's module runner imports files of the project only).
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test, vi } from 'vitest';
import { createMemoryModuleChannel, createModuleClient } from '@digi/module-ui';
import { createImportedPageLoader } from '@digi/workbench-core/module-ui/imported-page-loader.ts';
import { sha256Hex } from '@digi/workbench-core/runtime/local-inputs.ts';
import { DkNeeds } from '@digi/workbench-core/modules/dkneeds.ts';
import { schema } from '../../../tests/fixtures/modules/settings-a/workbench/gen/settings';

// the repository root from the working directory (Vitest runs this project in apps/web); support/patchkit-env.ts needs file: module URLs, which this DOM environment does not give
const root = resolve(process.cwd(), '../..');
const wasmPath = join(root, 'apps/web/public/patchkit.wasm');

const runs = join(root, 'out/runs');
mkdirSync(runs, { recursive: true });

const dkmod = new Uint8Array(readFileSync(join(root, 'dist/dkmod/test-settings-a-0.1.0.dkmod')));

async function loader() {
  const needs = await DkNeeds.create(new Uint8Array(readFileSync(wasmPath)).buffer);
  const revoked: string[] = [];
  return {
    revoked,
    loader: createImportedPageLoader({
      dkmod: { read: (b) => needs.dkmod(b), page: (b) => needs.dkmodPage(b) },
      sha256: sha256Hex,
      blobs: {
        create: (bytes) => {
          const file = join(mkdtempSync(join(runs, 'imported-page-')), 'index.mjs');
          writeFileSync(file, bytes);
          return pathToFileURL(file).href;
        },
        revoke: (url) => {
          revoked.push(url);
          rmSync(new URL('.', url), { recursive: true, force: true });
        },
      },
      importModule: (url) => import(/* @vite-ignore */ url),
    }),
  };
}

test('the page bundle of a real .dkmod loads through the loader and renders the setting it reads through the client', async () => {
  const { loader: load, revoked } = await loader();
  const page = await load.load(dkmod);
  assert.equal(page.definition.id, 'test/settings-a');
  assert.equal(page.author, 'digikit');
  expect(revoked).toHaveLength(1);

  const { channel } = createMemoryModuleChannel(schema);
  const settings = createModuleClient(channel).settings(schema);
  await settings.get('boot');
  expect(await settings.put('boot', 'intro.dkbs')).toMatchObject({ ok: true });
  const host = document.createElement('div');
  const dispose = page.definition.mount(host, channel);
  await vi.waitFor(() => expect(host.textContent).toContain('Boot value now: intro.dkbs'));
  dispose();
  expect(host.textContent).toBe('');
});
