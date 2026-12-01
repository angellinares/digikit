// The Transfer library of an app on the library model (src/library/modules-transfer-library.ts): repository files, imported files and packages, over
// memory stores and a fake compiler.
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { memoryBlobStore } from '../src/blob-store.ts';
import type { ImportedHost } from '../src/host/host.ts';
import { FakeCompiler } from '../src/library/fake-compiler.ts';
import { importedSource } from '../src/library/imported-source.ts';
import type { ModuleManifest } from '../src/library/manifest.ts';
import { RECORD_KIND } from '@digi/dk-session';
import { CompileError } from '../src/library/module-compiler.ts';
import { modulesTransferLibrary, type ModulesTransferDeps } from '../src/library/modules-transfer-library.ts';
import type { TransferLibrary } from '../src/transfer/env.ts';
import { A, B, compiler as fakeCompiler, dkm, manifest, pagedPkg, pkg, reader } from './library-fixtures.ts';

/** The imported folder in memory, with the calls made to it. */
function folder(files: Record<string, Uint8Array> = {}) {
  const m = new Map(Object.entries(files));
  const calls: string[] = [];
  const host: ImportedHost = {
    folder: async () => ({ path: '/data/modules', custom: false }),
    setFolder: async () => ({ path: '/data/modules', custom: false }),
    scan: async () => [...m].map(([path, b]) => ({ path, size: b.length })),
    read: async (name) => m.get(name)!.slice().buffer as ArrayBuffer,
    keep: async (name, bytes) => (calls.push(`keep ${name}`), m.set(name, bytes), name),
    remove: async (name) => void m.delete(name),
  };
  return { host, calls, files: m };
}

/** The repository's library: built files, a service and a port file per device. */
function repo(files: Record<string, Uint8Array>) {
  const reads: string[] = [];
  const scans: string[] = [];
  const lib: TransferLibrary = {
    scan: async (device) => (scans.push(device), Object.entries(files).map(([path, b]) => ({ path, size: b.length }))),
    read: async (_d, path) => (reads.push(path), files[path]!),
  };
  return { lib, reads, scans };
}

const SERVICE = new Uint8Array([1, 2, 3]);

function setup(
  over: {
    repo?: Record<string, Uint8Array> | null;
    imported?: Record<string, Uint8Array>;
    compiler?: FakeCompiler | null;
    /** The repository's modules as manifests (the developer edition gives them; the library then lists no built file of the repository). */
    repoModules?: ModuleManifest[];
    /** The page environment (the desktop gives it); the loaded page is a stub whose mount is `mounted`. */
    pages?: boolean;
  } = {},
) {
  const imported = folder(over.imported);
  const base = repo(
    over.repo === undefined
      ? { [`${A}/builtin.dkm`]: dkm('em/builtin'), 'fx.dks': SERVICE, [`${A}.dkport`]: SERVICE }
      : (over.repo ?? {}),
  );
  const packaged: string[] = [];
  const comp = over.compiler === undefined ? fakeCompiler() : over.compiler;
  let loads = 0;
  const deps: ModulesTransferDeps = {
    base: async () => (over.repo === null ? undefined : base.lib),
    ...(over.repoModules
      ? {
          repoModules: {
            manifests: async () => over.repoModules!,
            package: async (id: string) => (
              packaged.push(id),
              pkg(id, over.repoModules!.find((m) => m.id === id)?.ports)
            ),
          },
        }
      : {}),
    imported: importedSource(imported.host),
    blobs: memoryBlobStore(),
    async load() {
      loads++;
      return {
        dkmod: { ...reader, page: () => new TextEncoder().encode('page') },
        ...(comp ? { compiler: async () => comp } : {}),
      };
    },
    ...(over.pages
      ? {
          pages: {
            sha256: async () => 'page-hash',
            blobs: { create: () => 'blob:x', revoke: () => {} },
            importModule: async () => ({
              default: { id: 'em/paged', api: 1, Page: () => null, mount: () => () => {} },
            }),
          },
        }
      : {}),
    versions: async () => ({ runtimeVersion: 'r1', sdkVersion: 's1' }),
    devices: [A, B],
  };
  return { library: modulesTransferLibrary(deps), imported, base, packaged, comp, loads: () => loads };
}

const paths = async (lib: TransferLibrary, device = A) => (await lib.scan(device)).map((f) => f.path).sort();

test('the list holds the repository files, its services and port files, and each package as a row from its manifest that is compiled when it is read', async () => {
  const { library, comp } = setup({ imported: { 'mine.dkmod': pkg('em/mine'), 'x.dkm': dkm('em/x') } });
  const files = await library.scan(A);
  assert.deepEqual(files.map((f) => f.path).sort(), [
    `${A}.dkport`,
    `${A}/builtin.dkm`,
    'fx.dks',
    'imported/mine.dkmod',
    'imported/x.dkm',
  ]);
  const row = files.find((f) => f.path === 'imported/mine.dkmod')!;
  assert.deepEqual(row, {
    path: 'imported/mine.dkmod',
    size: 0,
    uncompiled: { id: 'em/mine', version: '0.1.0', group: 'Machines', needs: [], requires: [] },
  });
  assert.deepEqual(comp!.calls, [], 'the list compiles nothing');
  const built = await library.read(A, 'imported/mine.dkmod');
  assert.deepEqual(built, dkm('em/mine', { salt: A.length }), 'the bytes are the compiled .dkm');
  assert.deepEqual(await library.read(A, 'fx.dks'), SERVICE);
  assert.deepEqual(comp!.calls, [A]);
  await library.read(A, 'imported/mine.dkmod'); // the build is kept
  assert.deepEqual(comp!.calls, [A]);
});

test('a package for the other device is not listed', async () => {
  const { library } = setup({ repo: null, imported: { 'b.dkmod': pkg('em/b', [`${B}-1.12`]) } });
  assert.deepEqual(await paths(library, A), []);
  assert.deepEqual(await paths(library, B), ['imported/b.dkmod']);
});

test('with repository manifests the modules are rows from them, only the services and port files are read from the repository, and a module is packaged and compiled when read', async () => {
  const { library, base, comp, packaged } = setup({
    repoModules: [manifest('em/draw', [], [], 'machine'), manifest('em/note', [`${B}-1.12`])],
  });
  const files = await library.scan(A);
  assert.deepEqual(
    files.map((f) => f.path).sort(),
    [`${A}.dkport`, 'em/draw.dkm', 'fx.dks'],
    'no built file of the repository, no module of the other device',
  );
  assert.deepEqual(packaged, []);
  assert.deepEqual(comp!.calls, []);
  assert.deepEqual(base.reads, []);
  const dkmBytes = await library.read(A, 'em/draw.dkm');
  assert.deepEqual(dkmBytes, dkm('em/draw', { salt: A.length }));
  assert.deepEqual(packaged, ['em/draw']);
  assert.deepEqual(comp!.calls, [A]);
});

test('an edition without repository modules lists only the imported files', async () => {
  const { library, base } = setup({ repo: null, imported: { 'mine.dkmod': pkg('em/mine') } });
  assert.deepEqual(await paths(library), ['imported/mine.dkmod']);
  assert.deepEqual(base.scans, []);
  await assert.rejects(library.read(A, 'fx.dks'), /not in the library any more/);
});

test('the repository library is scanned once per list', async () => {
  const { library, base } = setup({ imported: { 'mine.dkmod': pkg('em/mine') } });
  await library.scan(A);
  assert.deepEqual(base.scans, [A]);
});

test('Add keeps a .dkm and a .dkmod in the imported folder and compiles nothing', async () => {
  const { library, imported, comp, loads } = setup();
  const lines = await library.addFiles!([
    { name: 'mine.dkmod', data: pkg('em/mine') },
    { name: 'x.dkm', data: dkm('em/x') },
  ]);
  assert.deepEqual(lines, ['Added mine.dkmod (em/mine 0.1.0) to the list', 'Added x.dkm (em/x 0.1.2) to the list']);
  assert.deepEqual(imported.calls, ['keep mine.dkmod', 'keep x.dkm']);
  assert.deepEqual(comp!.calls, [], 'the compile is the install');
  assert.equal(loads(), 1);
  assert.deepEqual(await paths(library), [
    `${A}.dkport`,
    `${A}/builtin.dkm`,
    'fx.dks',
    'imported/mine.dkmod',
    'imported/x.dkm',
  ]);
});

test('an id that is already in the library is refused: against a repository file, an imported package, or another file name', async () => {
  const { library, imported } = setup({ imported: { 'mine.dkmod': pkg('em/mine') } });
  const lines = await library.addFiles!([
    { name: 'again.dkmod', data: pkg('em/builtin') },
    { name: 'copy.dkmod', data: pkg('em/mine') },
    { name: 'copy.dkm', data: dkm('em/builtin') },
    { name: 'new.dkmod', data: pkg('em/new') },
  ]);
  assert.deepEqual(lines, [
    'again.dkmod was not added: em/builtin is already in the library',
    'copy.dkmod was not added: em/mine is already in the library',
    'copy.dkm was not added: em/builtin is already in the library',
    'Added new.dkmod (em/new 0.1.0) to the list',
  ]);
  assert.deepEqual(imported.calls, ['keep new.dkmod']);
});

test('a package that does not build is listed, and reading it throws the compiler log; a bad file is an error at import', async () => {
  const { library } = setup();
  const lines = await library.addFiles!([{ name: 'bad.dkmod', data: pkg('em/bad') }]);
  assert.deepEqual(lines, ['Added bad.dkmod (em/bad 0.1.0) to the list'], 'no compile noise at import');
  assert.deepEqual(await paths(library), [`${A}.dkport`, `${A}/builtin.dkm`, 'fx.dks', 'imported/bad.dkmod']);
  await assert.rejects(
    library.read(A, 'imported/bad.dkmod'),
    (e) => e instanceof CompileError && e.message === 'error: no such symbol',
  );
  await assert.rejects(library.addFiles!([{ name: 'junk.dkm', data: new Uint8Array(8) }]), /not a \.dkm module file/);
});

test('without a compiler a .dkmod is refused with the reason and a .dkm is still added', async () => {
  const { library, imported } = setup({ compiler: null });
  const lines = await library.addFiles!([
    { name: 'mine.dkmod', data: pkg('em/mine') },
    { name: 'x.dkm', data: dkm('em/x') },
  ]);
  assert.match(lines[0]!, /mine\.dkmod was not added: the module compiler is not available/);
  assert.match(lines[1]!, /Added x\.dkm/);
  assert.deepEqual(imported.calls, ['keep x.dkm']);
});

test('Add tells what it does while it runs and ends silent, also when it fails', async () => {
  const { library } = setup({ repoModules: [manifest('em/builtin')] });
  const notes: (string | undefined)[] = [];
  library.onNote!((t) => notes.push(t));
  await library.addFiles!([{ name: 'mine.dkmod', data: pkg('em/mine') }]);
  const said = notes.filter((n): n is string => n !== undefined);
  assert.ok(said.includes('Adding mine.dkmod…'), said.join(' | '));
  assert.ok(!said.some((s) => s.startsWith('Compiling')), 'an import compiles nothing');
  assert.ok(!said.includes('Reading the library…'), 'an import does not read the repository library');
  assert.equal(notes.at(-1), undefined);

  const broken = setup({ compiler: null });
  const seen: (string | undefined)[] = [];
  broken.library.onNote!((t) => seen.push(t));
  const bad = new Uint8Array([1, 2, 3]);
  await assert.rejects(broken.library.addFiles!([{ name: 'bad.dkm', data: bad }]), /not a .dkm module file/);
  assert.equal(seen.at(-1), undefined);
});

test('a compiler that throws ends the read with its error instead of silence', async () => {
  const throwing = new FakeCompiler({
    build: () => new Uint8Array(),
  });
  throwing.compile = async () => {
    throw new Error('the worker died');
  };
  const { library } = setup({ compiler: throwing, imported: { 'mine.dkmod': pkg('em/mine') } });
  await library.scan(A);
  await assert.rejects(library.read(A, 'imported/mine.dkmod'), /the worker died/);
});

test('importing a .dkmod reads no repository library and packages no repository module', async () => {
  const { library, base, comp, packaged } = setup({ repoModules: [manifest('em/builtin')] });
  await library.addFiles!([{ name: 'mine.dkmod', data: pkg('em/mine') }]);
  assert.deepEqual(base.scans, [], 'no repository scan');
  assert.deepEqual(packaged, []);
  assert.deepEqual(comp!.calls, []);
  await library.scan(A);
  assert.deepEqual(base.scans, [A], 'the repository is read when the library is read');
});

test('Remove drops an imported .dkmod and .dkm (the builds of a package with it) and leaves the repository files', async () => {
  const { library, imported, comp } = setup({
    imported: { 'mine.dkmod': pkg('em/mine'), 'x.dkm': dkm('em/x'), 'bad.dkmod': pkg('em/bad') },
  });
  await library.scan(A);
  await library.read(A, 'imported/mine.dkmod');
  assert.equal(library.removable!('imported/mine.dkmod'), true);
  assert.equal(library.removable!(`${A}/builtin.dkm`), false);
  const lines = await library.removeFiles!([
    'imported/mine.dkmod',
    'imported/x.dkm',
    'imported/bad.dkmod',
    `${A}/builtin.dkm`,
  ]);
  assert.deepEqual([...imported.files.keys()], [], 'the imported files are removed');
  assert.deepEqual(lines, ['Removed mine.dkmod', 'Removed x.dkm', 'Removed bad.dkmod']);
  assert.deepEqual(await paths(library), [`${A}.dkport`, `${A}/builtin.dkm`, 'fx.dks']);
  // the builds went with the package: the same package imported again compiles again
  const n = comp!.calls.length;
  await library.addFiles!([{ name: 'mine.dkmod', data: pkg('em/mine') }]);
  await library.scan(A);
  await library.read(A, 'imported/mine.dkmod');
  assert.ok(comp!.calls.length > n, 'the cache entry was dropped');
});

test('Remove ignores a repository path and a path that is not in the library', async () => {
  const { library, imported } = setup({ imported: { 'mine.dkmod': pkg('em/mine') } });
  await library.scan(A);
  const lines = await library.removeFiles!([`${A}/builtin.dkm`, 'imported/ghost.dkm']);
  assert.deepEqual(lines, []);
  assert.deepEqual([...imported.files.keys()], ['mine.dkmod']);
});

test("a package that carries a page tells the user at import that it runs with Workbench's access", async () => {
  const { library } = setup({ pages: true });
  const lines = await library.addFiles!([
    { name: 'paged.dkmod', data: pagedPkg('em/paged', 'acme') },
    { name: 'plain.dkmod', data: pkg('em/plain') },
  ]);
  assert.deepEqual(
    lines.filter((l) => l.includes('Workbench page')),
    ["paged.dkmod includes a Workbench page from acme. It runs with Workbench's access."],
  );
});

test('the page of an imported module is loaded for its id; a module without a page, an unknown id and an app without page support have none', async () => {
  const withPages = setup({
    pages: true,
    imported: { 'paged.dkmod': pagedPkg('em/paged', 'acme'), 'plain.dkmod': pkg('em/plain') },
  });
  const page = await withPages.library.importedPage!('em/paged');
  assert.equal(page?.author, 'acme');
  assert.equal(page?.definition.id, 'em/paged');
  assert.equal(await withPages.library.importedPage!('em/plain'), undefined);
  assert.equal(await withPages.library.importedPage!('em/none'), undefined);
  assert.equal(setup({ imported: { 'paged.dkmod': pagedPkg('em/paged') } }).library.importedPage, undefined);
});

test('a source module is listed in the group its compiled file has (the card path of the install), not the one of its manifest type', async () => {
  const lfo = new FakeCompiler({ build: (b) => dkm(reader.read(b).id, { recordKind: RECORD_KIND.LFO_SHAPE }) });
  const { library } = setup({ repoModules: [manifest('em/shape', [], [], 'raw')], compiler: lfo });
  const group = async () => (await library.scan(A)).find((f) => f.path.includes('shape'))!.uncompiled!.group;
  assert.equal(await group(), 'Tools', 'before a compile only the manifest says');
  await library.read(A, (await library.scan(A)).find((f) => f.path.includes('shape'))!.path);
  assert.equal(await group(), 'LFO shapes');
});
