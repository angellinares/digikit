// The Transfer library of an app on the library model (src/library/modules-transfer-library.ts): repository files, imported files and packages, over
// memory stores and a fake compiler.
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { memoryBlobStore } from '../src/blob-store.ts';
import type { ImportedHost } from '../src/host/host.ts';
import { FakeCompiler } from '../src/library/fake-compiler.ts';
import { importedSource } from '../src/library/imported-source.ts';
import type { LibraryEntry } from '../src/library/library-entry.ts';
import { modulesTransferLibrary, type ModulesTransferDeps } from '../src/library/modules-transfer-library.ts';
import type { TransferLibrary } from '../src/transfer/env.ts';
import { A, B, compiler as fakeCompiler, dkm, pagedPkg, pkg, reader } from './library-fixtures.ts';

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
    /** The repository's ids read without a scan (the desktop gives them). */
    baseIds?: string[];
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
  const failures: [string, string, string][] = [];
  const comp = over.compiler === undefined ? fakeCompiler() : over.compiler;
  let loads = 0;
  const deps: ModulesTransferDeps = {
    base: async () => (over.repo === null ? undefined : base.lib),
    ...(over.baseIds ? { baseIds: async () => over.baseIds! } : {}),
    imported: importedSource(imported.host),
    blobs: memoryBlobStore(),
    async load() {
      loads++;
      return {
        dkmod: { ...reader, page: () => new TextEncoder().encode('page') },
        ...(comp ? { compiler: comp } : {}),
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
    buildFailed: (device: string, entry: LibraryEntry, text: string) => failures.push([device, entry.id, text]),
  };
  return { library: modulesTransferLibrary(deps), imported, base, failures, comp, loads: () => loads };
}

const paths = async (lib: TransferLibrary, device = A) => (await lib.scan(device)).map((f) => f.path).sort();

test('the list holds the repository files, its services and port files, and each package under its own path with the .dkm it built', async () => {
  const { library, comp } = setup({ imported: { 'mine.dkmod': pkg('em/mine'), 'x.dkm': dkm('em/x') } });
  const files = await library.scan(A);
  assert.deepEqual(files.map((f) => f.path).sort(), [
    `${A}.dkport`,
    `${A}/builtin.dkm`,
    'fx.dks',
    'imported/mine.dkmod',
    'imported/x.dkm',
  ]);
  const built = await library.read(A, 'imported/mine.dkmod');
  assert.deepEqual(built, dkm('em/mine', { salt: A.length }), 'the bytes are the compiled .dkm');
  assert.equal(files.find((f) => f.path === 'imported/mine.dkmod')!.size, built.length);
  assert.deepEqual(await library.read(A, 'fx.dks'), SERVICE);
  assert.deepEqual(comp!.calls, [A]);
  await library.scan(A); // the build is cached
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

test('Add keeps a .dkm and a .dkmod in the imported folder, compiles the package for every device, and writes nothing else', async () => {
  const { library, imported, comp, loads } = setup();
  const lines = await library.addFiles!([
    { name: 'mine.dkmod', data: pkg('em/mine') },
    { name: 'x.dkm', data: dkm('em/x') },
  ]);
  assert.deepEqual(lines, ['Added mine.dkmod (em/mine 0.1.0) to the list', 'Added x.dkm (em/x 0.1.2) to the list']);
  assert.deepEqual(imported.calls, ['keep mine.dkmod', 'keep x.dkm']);
  assert.deepEqual(comp!.calls.sort(), [A, B].sort(), 'built for both devices at import');
  assert.equal(loads(), 1);
  assert.deepEqual(await paths(library), [
    `${A}.dkport`,
    `${A}/builtin.dkm`,
    'fx.dks',
    'imported/mine.dkmod',
    'imported/x.dkm',
  ]);
  assert.deepEqual(comp!.calls.sort(), [A, B].sort(), 'the list reads the cache');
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

test('a package that does not build is told at import and once in the log, and is listed as a row that did not compile; a bad file is an error', async () => {
  const { library, failures } = setup();
  const lines = await library.addFiles!([{ name: 'bad.dkmod', data: pkg('em/bad') }]);
  assert.equal(lines[0], 'Added bad.dkmod (em/bad 0.1.0) to the list');
  assert.deepEqual(lines.slice(1), [
    `bad.dkmod does not build for ${A}: error: no such symbol`,
    `bad.dkmod does not build for ${B}: error: no such symbol`,
  ]);
  assert.deepEqual(await paths(library), [`${A}.dkport`, `${A}/builtin.dkm`, 'fx.dks', 'imported/bad.dkmod']);
  await paths(library);
  assert.deepEqual(failures, [[A, 'em/bad', 'error: no such symbol']], 'reported once per device and package');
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

test('a package that does not build is a row with the compiler log and no bytes, and a later good build replaces it', async () => {
  let broken = true;
  const comp = new FakeCompiler({
    build: (b, device) => dkm(reader.read(b).id, { salt: device.length }),
    fail: () => (broken ? 'error: runtime 1 has no such symbol' : undefined),
  });
  const { library } = setup({ imported: { 'mine.dkmod': pkg('em/mine') }, compiler: comp });
  const failed = (await library.scan(A)).find((f) => f.path.endsWith('mine.dkmod'))!;
  assert.deepEqual(failed, {
    path: failed.path,
    size: 0,
    compileFailed: {
      id: 'em/mine',
      version: '0.1.0',
      group: 'Machines',
      log: 'error: runtime 1 has no such symbol',
    },
  });
  broken = false; // e.g. after a runtime or SDK update: the next list compiles it
  const fixed = (await library.scan(A)).find((f) => f.path.endsWith('mine.dkmod'))!;
  assert.equal(fixed.compileFailed, undefined);
  assert.ok(fixed.size > 0);
});

test('Add tells what it does while it runs: the library, the import, each compile; and ends silent, also when it fails', async () => {
  const { library } = setup({ baseIds: ['em/builtin'] });
  const notes: (string | undefined)[] = [];
  library.onNote!((t) => notes.push(t));
  await library.addFiles!([{ name: 'mine.dkmod', data: pkg('em/mine') }]);
  const said = notes.filter((n): n is string => n !== undefined);
  assert.ok(said.includes('Adding mine.dkmod…'), said.join(' | '));
  assert.ok(said.includes(`Compiling mine.dkmod for ${A}…`) && said.includes(`Compiling mine.dkmod for ${B}…`));
  assert.ok(!said.includes('Reading the library…'), 'an import does not read the repository library');
  assert.equal(notes.at(-1), undefined);

  const broken = setup({ compiler: null });
  const seen: (string | undefined)[] = [];
  broken.library.onNote!((t) => seen.push(t));
  const bad = new Uint8Array([1, 2, 3]);
  await assert.rejects(broken.library.addFiles!([{ name: 'bad.dkm', data: bad }]), /not a .dkm module file/);
  assert.equal(seen.at(-1), undefined);
});

test('a compiler that throws or never answers ends Add with an error instead of silence', async () => {
  const throwing = new FakeCompiler({
    build: () => new Uint8Array(),
  });
  throwing.compile = async () => {
    throw new Error('the worker died');
  };
  const { library } = setup({ compiler: throwing });
  await assert.rejects(library.addFiles!([{ name: 'mine.dkmod', data: pkg('em/mine') }]), /the worker died/);
});

test('importing a .dkmod reads and builds no repository library: only the imported entry is compiled', async () => {
  const { library, base, comp } = setup({ baseIds: ['em/builtin'] });
  await library.addFiles!([{ name: 'mine.dkmod', data: pkg('em/mine') }]);
  assert.deepEqual(base.scans, [], 'no repository scan');
  assert.deepEqual(comp!.calls.sort(), [A, B].sort());
  await library.scan(A);
  assert.deepEqual(base.scans, [A], 'the repository is read when the library is read');
});

test('Remove drops an imported .dkmod, .dkm and failed row (their builds with them) and leaves the repository files', async () => {
  const { library, imported, comp } = setup({
    imported: { 'mine.dkmod': pkg('em/mine'), 'x.dkm': dkm('em/x'), 'bad.dkmod': pkg('em/bad') },
  });
  const before = await library.scan(A);
  assert.ok(
    before.some((f) => f.compileFailed),
    'the failed row is listed',
  );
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
