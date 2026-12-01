// The site's Transfer library (src/transfer/web-library.ts): the shipped index, the files it names, the files the user adds, the source files.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'vitest';
import { runtimeDeviceIds } from '@digi/workbench-core/data/device-profiles.ts';
import { FakeCompiler } from '@digi/workbench-core/library/fake-compiler.ts';
import { createWebLibrary, type WebLibraryOptions } from '../src/transfer/web-library.ts';

const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
/** A .dkm header: magic, a name at 0x40 and a version at 0x34; the rest zero. */
function dkm(name: string): Uint8Array {
  const b = new Uint8Array(0xa0);
  b.set([0x44, 0x4b, 0x4d, 0x46]);
  b.set(new TextEncoder().encode(name), 0x40);
  return b;
}
const [A, B] = runtimeDeviceIds as [string, string];
const SINE = dkm('test/sine');
const index = {
  modules: [
    {
      id: 'test/sine',
      name: 'SINE',
      summary: 's',
      kind: 'machines',
      version: '0.1.0',
      devices: { [A]: { file: `${A}/sine.dkm`, size: SINE.length, sha256: sha(SINE) } },
      source: ['module.toml', 'src/module.c'],
    },
  ],
};

function setup(overrides: Record<string, Uint8Array> = {}, options: WebLibraryOptions = {}) {
  const asked: string[] = [];
  const lib = createWebLibrary(
    {
      bytes: async (p) => {
        asked.push(p);
        const b = overrides[p] ?? (p === `${A}/sine.dkm` ? SINE : undefined);
        if (!b) throw new Error(`${p}: 404`);
        return b;
      },
      text: async (p) => (p === 'index.json' ? JSON.stringify(index) : `text of ${p}`),
    },
    options,
  );
  return { ...lib, asked };
}

test('the library lists the shipped files of the device and reads them', async () => {
  const { library } = setup();
  assert.deepEqual(await library.scan(A), [{ path: `${A}/sine.dkm`, size: SINE.length }]);
  assert.deepEqual(await library.scan(B), []);
  assert.deepEqual(await library.read(A, `${A}/sine.dkm`), SINE);
});

test('a shipped file that does not match the index is refused', async () => {
  const { library } = setup({ [`${A}/sine.dkm`]: dkm('digikit/other') });
  await library.scan(A);
  await assert.rejects(library.read(A, `${A}/sine.dkm`), /does not match/);
});

test('added files join the list; one with the same module id replaces the shipped file; a non-module is refused', async () => {
  const { library } = setup();
  const lines = await library.addFiles!([{ name: 'mine.dkm', data: dkm('test/sine') }]);
  assert.match(lines[0], /Added mine\.dkm \(test\/sine/);
  const files = await library.scan(A);
  assert.deepEqual(
    files.map((f) => f.path),
    ['added/mine.dkm'],
  );
  assert.deepEqual(await library.read(A, 'added/mine.dkm'), dkm('test/sine'));
  await assert.rejects(library.addFiles!([{ name: 'x.dkm', data: new Uint8Array(10) }]), /not a \.dkm/);
});

test('a .dkmod is refused with a message while the site cannot read packages, and the other files are still added', async () => {
  const { library } = setup();
  const lines = await library.addFiles!([
    { name: 'pkg.dkmod', data: new Uint8Array(4) },
    { name: 'mine.dkm', data: dkm('test/sine') },
  ]);
  assert.match(lines[0], /Importing \.dkmod files on the site is not supported yet/);
  assert.match(lines[1], /Added mine\.dkm/);
  assert.deepEqual(
    (await library.scan(A)).map((f) => f.path),
    ['added/mine.dkm'],
  );
});

test('the sources are known after a scan and read from the site', async () => {
  const { library, source } = setup();
  assert.deepEqual(source.files('test/sine'), []);
  await library.scan(A);
  assert.deepEqual(source.files('test/sine'), ['module.toml', 'src/module.c']);
  assert.equal(await source.read('test/sine', 'src/module.c'), 'text of src/test/sine/src/module.c');
});

const PACKAGE = new TextEncoder().encode('a .dkmod');
const reader = {
  read: () => ({
    id: 'em/demo',
    version: '1.0.0',
    author: 'em',
    type: 'machine',
    page_sha256: null,
    files: [],
    manifest: { id: 'em/demo', version: '1.0.0', type: 'machine', ports: [], needs: [], requires: [], runtime: true },
    module_toml: '[module]\nid = "em/demo"\n',
  }),
};

test('where the toolchain loads, a .dkmod is read and kept; the toolchain is loaded once', async () => {
  let loads = 0;
  const compiler = new FakeCompiler({ build: () => dkm('em/demo') });
  const { library, modules } = setup(
    {},
    {
      async load() {
        loads++;
        return { dkmod: reader, compiler: async () => compiler };
      },
    },
  );
  const lines = await library.addFiles!([
    { name: 'a.dkmod', data: PACKAGE },
    { name: 'b.dkmod', data: PACKAGE },
  ]);
  assert.match(lines[0]!, /Added a\.dkmod \(em\/demo 1\.0\.0\)/);
  assert.match(lines[1]!, /Added b\.dkmod/);
  assert.equal(loads, 1);
  const target = { device: A, runtimeVersion: '1', sdkVersion: '1' };
  const entries = await modules.list(target);
  const packages = entries.filter((e) => e.kind === 'dkmod');
  assert.deepEqual(
    packages.map((e) => [e.kind, e.id, e.path]),
    [
      ['dkmod', 'em/demo', 'added/a.dkmod'],
      ['dkmod', 'em/demo', 'added/b.dkmod'],
    ],
  );
  assert.deepEqual(compiler.calls, [], 'listing compiles nothing');
  for (const p of packages) await modules.compile(p, target);
  assert.deepEqual(compiler.calls, [A], 'both packages are the same bytes: built once, then from the cache');
});

test('where the toolchain is not available, a .dkmod is refused with the message', async () => {
  const { library } = setup({}, { load: async () => undefined });
  const lines = await library.addFiles!([
    { name: 'a.dkmod', data: PACKAGE },
    { name: 'mine.dkm', data: dkm('test/sine') },
  ]);
  assert.match(lines[0]!, /Importing \.dkmod files on the site is not supported yet/);
  assert.match(lines[1]!, /Added mine\.dkm/);
});
