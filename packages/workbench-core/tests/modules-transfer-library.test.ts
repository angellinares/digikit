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
import { compiler as fakeCompiler, dkm, pkg, reader } from './library-fixtures.ts';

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
  } = {},
) {
  const imported = folder(over.imported);
  const base = repo(
    over.repo === undefined
      ? { 'dt2/builtin.dkm': dkm('em/builtin'), 'fx.dks': SERVICE, 'dt2.dkport': SERVICE }
      : (over.repo ?? {}),
  );
  const failures: [string, string, string][] = [];
  const comp = over.compiler === undefined ? fakeCompiler() : over.compiler;
  let loads = 0;
  const deps: ModulesTransferDeps = {
    base: async () => (over.repo === null ? undefined : base.lib),
    imported: importedSource(imported.host),
    blobs: memoryBlobStore(),
    async load() {
      loads++;
      return { dkmod: reader, ...(comp ? { compiler: comp } : {}) };
    },
    versions: async () => ({ runtimeVersion: 'r1', sdkVersion: 's1' }),
    devices: ['dt2', 'dn2'],
    buildFailed: (device: string, entry: LibraryEntry, text: string) => failures.push([device, entry.id, text]),
  };
  return { library: modulesTransferLibrary(deps), imported, base, failures, comp, loads: () => loads };
}

const paths = async (lib: TransferLibrary, device = 'dt2') => (await lib.scan(device)).map((f) => f.path).sort();

test('the list holds the repository files, its services and port files, and each package under its own path with the .dkm it built', async () => {
  const { library, comp } = setup({ imported: { 'mine.dkmod': pkg('em/mine'), 'x.dkm': dkm('em/x') } });
  const files = await library.scan('dt2');
  assert.deepEqual(files.map((f) => f.path).sort(), [
    'dt2.dkport',
    'dt2/builtin.dkm',
    'fx.dks',
    'imported/mine.dkmod',
    'imported/x.dkm',
  ]);
  const built = await library.read('dt2', 'imported/mine.dkmod');
  assert.deepEqual(built, dkm('em/mine', { salt: 'dt2'.length }), 'the bytes are the compiled .dkm');
  assert.equal(files.find((f) => f.path === 'imported/mine.dkmod')!.size, built.length);
  assert.deepEqual(await library.read('dt2', 'fx.dks'), SERVICE);
  assert.deepEqual(comp!.calls, ['dt2']);
  await library.scan('dt2'); // the build is cached
  assert.deepEqual(comp!.calls, ['dt2']);
});

test('an edition without repository modules lists only the imported files', async () => {
  const { library, base } = setup({ repo: null, imported: { 'mine.dkmod': pkg('em/mine') } });
  assert.deepEqual(await paths(library), ['imported/mine.dkmod']);
  assert.deepEqual(base.scans, []);
  await assert.rejects(library.read('dt2', 'fx.dks'), /not in the library any more/);
});

test('the repository library is scanned once per list', async () => {
  const { library, base } = setup({ imported: { 'mine.dkmod': pkg('em/mine') } });
  await library.scan('dt2');
  assert.deepEqual(base.scans, ['dt2']);
});

test('Add keeps a .dkm and a .dkmod in the imported folder, compiles the package for every device, and writes nothing else', async () => {
  const { library, imported, comp, loads } = setup();
  const lines = await library.addFiles!([
    { name: 'mine.dkmod', data: pkg('em/mine') },
    { name: 'x.dkm', data: dkm('em/x') },
  ]);
  assert.deepEqual(lines, ['Added mine.dkmod (em/mine 0.1.0) to the list', 'Added x.dkm (em/x 0.1.2) to the list']);
  assert.deepEqual(imported.calls, ['keep mine.dkmod', 'keep x.dkm']);
  assert.deepEqual(comp!.calls.sort(), ['dn2', 'dt2'], 'built for both devices at import');
  assert.equal(loads(), 1);
  assert.deepEqual(await paths(library), [
    'dt2.dkport',
    'dt2/builtin.dkm',
    'fx.dks',
    'imported/mine.dkmod',
    'imported/x.dkm',
  ]);
  assert.deepEqual(comp!.calls.sort(), ['dn2', 'dt2'], 'the list reads the cache');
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
    'bad.dkmod does not build for dt2: error: no such symbol',
    'bad.dkmod does not build for dn2: error: no such symbol',
  ]);
  assert.deepEqual(await paths(library), ['dt2.dkport', 'dt2/builtin.dkm', 'fx.dks', 'imported/bad.dkmod']);
  await paths(library);
  assert.deepEqual(failures, [['dt2', 'em/bad', 'error: no such symbol']], 'reported once per device and package');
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
  const failed = (await library.scan('dt2')).find((f) => f.path.endsWith('mine.dkmod'))!;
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
  const fixed = (await library.scan('dt2')).find((f) => f.path.endsWith('mine.dkmod'))!;
  assert.equal(fixed.compileFailed, undefined);
  assert.ok(fixed.size > 0);
});
