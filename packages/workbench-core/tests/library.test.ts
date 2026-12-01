// The library model (src/library): entries of built files and imported packages, their compatibility with a target, the build cache and import.
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { memoryBlobStore } from '../src/blob-store.ts';
import { FakeCompiler } from '../src/library/fake-compiler.ts';
import { CompileError } from '../src/library/module-compiler.ts';
import { A, B, compiler, dkm, folders, manifest, memory, pkg, reader } from './library-fixtures.ts';
import { AlreadyInLibraryError, createLibrary, type LibraryTarget } from '../src/library/library.ts';
import type { LibrarySource } from '../src/library/library-source.ts';
import { type RuntimeIdentity } from '../src/modules/services.ts';

const readOnly: LibrarySource = { id: 'ro', scan: async () => [], read: async () => new Uint8Array() };

const identity: RuntimeIdentity = { version: 0x010000, fingerprint: null, fw: null };
const target = (over: Partial<LibraryTarget> = {}): LibraryTarget => ({
  device: A,
  runtimeVersion: '1.0',
  sdkVersion: 's1',
  check: { identity, services: [], ports: [], runtimeServices: new Set() },
  ...over,
});
const verdict = async (lib: ReturnType<typeof createLibrary>, id: string, t = target()) =>
  (await lib.list(t)).find((e) => e.id === id)?.compatibility;
const whys = (c: Awaited<ReturnType<typeof verdict>>) => (c?.kind === 'refused' ? c.reasons.map((r) => r.why) : []);

test('built files and packages are listed with kind, version and devices; services and port files are no modules', async () => {
  const fake = compiler();
  const lib = createLibrary({
    sources: [
      memory('a', {
        [`${A}/x.dkm`]: dkm('em/x'),
        [`${A}/s.dks`]: dkm('s'),
        'p.dkport': dkm('p'),
        'em-y.dkmod': pkg('em/y', [`${B}-1.12`, `${A}-1.17`]),
      }),
    ],
    blobs: memoryBlobStore(),
    compiler: async () => fake,
    dkmod: reader,
  });
  const entries = await lib.list(target());
  assert.deepEqual(
    entries.map((e) => [e.kind, e.id, e.version, e.devices]),
    [
      ['built', 'em/x', '0.1.2', [A]],
      ['dkmod', 'em/y', '0.1.0', [B, A]],
    ],
  );
  assert.equal(entries[1]!.module, undefined, 'a package is listed from its manifest: no build yet');
  assert.equal(entries[1]!.manifest?.type, 'machine');
  assert.deepEqual(fake.calls, [], 'listing compiles nothing');
});

test('a module the target accepts is ok', async () => {
  const lib = createLibrary({ sources: [memory('a', { 'x.dkm': dkm('em/x') })], blobs: memoryBlobStore() });
  assert.deepEqual(await verdict(lib, 'em/x'), { kind: 'ok' });
});

test('a module that needs a service nobody provides is refused with the service refusal', async () => {
  const lib = createLibrary({
    sources: [memory('a', { 'x.dkm': dkm('em/x', { needs: ['ghost'] }) })],
    blobs: memoryBlobStore(),
  });
  const c = await verdict(lib, 'em/x');
  assert.deepEqual(whys(c), ['service']);
  assert.ok(c?.kind === 'refused' && c.reasons[0]!.why === 'service' && c.reasons[0].refusal.kind === 'unknown-hash');
});

test('a file without the header table of this runtime is refused as built for an older runtime', async () => {
  const lib = createLibrary({
    sources: [memory('a', { 'x.dkm': dkm('em/x', { table: false }) })],
    blobs: memoryBlobStore(),
  });
  assert.deepEqual(whys(await verdict(lib, 'em/x')), ['older-runtime']);
});

test('a package for other devices is refused for this one, and is not compiled', async () => {
  const fake = compiler();
  const lib = createLibrary({
    sources: [memory('a', { 'y.dkmod': pkg('em/y', [`${B}-1.12`]) })],
    blobs: memoryBlobStore(),
    compiler: async () => fake,
    dkmod: reader,
  });
  assert.deepEqual(whys(await verdict(lib, 'em/y')), ['device']);
  assert.deepEqual(fake.calls, []);
});

test('a package that does not compile fails its compile with the compiler log, and is listed as usual', async () => {
  const lib = createLibrary({
    sources: [memory('a', { 'b.dkmod': pkg('em/bad') })],
    blobs: memoryBlobStore(),
    compiler: async () => compiler(),
    dkmod: reader,
  });
  const [entry] = await lib.list(target());
  assert.equal(entry!.compatibility.kind, 'ok', 'a compile error shows only when it is installed');
  await assert.rejects(
    lib.compile(entry!, target()),
    (e) => e instanceof CompileError && e.message === 'error: no such symbol',
  );
});

test('entries are unchecked without a target to check against, and compile needs a compiler', async () => {
  const lib = createLibrary({
    sources: [memory('a', { 'x.dkm': dkm('em/x'), 'y.dkmod': pkg('em/y') })],
    blobs: memoryBlobStore(),
    dkmod: reader,
  });
  assert.deepEqual(await verdict(lib, 'em/x', target({ check: undefined })), { kind: 'unchecked' });
  assert.deepEqual(await verdict(lib, 'em/y', target({ check: undefined })), { kind: 'unchecked' });
  const [, y] = await lib.list(target());
  await assert.rejects(lib.compile(y!, target()), /compiler is not available/);
});

test('a package is compiled once for the same device, runtime, SDK and toolchain', async () => {
  const fake = compiler();
  const lib = createLibrary({
    sources: [memory('a', { 'y.dkmod': pkg('em/y') })],
    blobs: memoryBlobStore(),
    compiler: async () => fake,
    dkmod: reader,
  });
  const [entry] = await lib.list(target());
  const first = await lib.compile(entry!, target());
  const again = await lib.compile(entry!, target());
  assert.deepEqual(fake.calls, [A]);
  assert.deepEqual(again.bytes, first.bytes);
  assert.equal(first.id, 'em/y');
});

test('a change of device, runtime version, SDK version, toolchain or package builds again', async () => {
  const blobs = memoryBlobStore();
  const files = { 'y.dkmod': pkg('em/y') };
  const run = async (c: FakeCompiler, t: LibraryTarget, f = files) => {
    const lib = createLibrary({ sources: [memory('a', f)], blobs, compiler: async () => c, dkmod: reader });
    await lib.compile((await lib.list(t))[0]!, t);
  };
  const base = compiler();
  await run(base, target());
  assert.equal(base.calls.length, 1);
  await run(base, target({ device: B }));
  await run(base, target({ runtimeVersion: '1.1' }));
  await run(base, target({ sdkVersion: 's2' }));
  assert.equal(base.calls.length, 4, 'each key part builds again');
  const other = compiler('tc-2');
  await run(other, target());
  assert.equal(other.calls.length, 1, 'another toolchain builds again');
  await run(base, target(), { 'y.dkmod': pkg('em/y', [`${A}-1.17`], '# changed\n') });
  assert.equal(base.calls.length, 5, 'another package file builds again');
  await run(base, target());
  assert.equal(base.calls.length, 5, 'the first build is still cached');
});

test('a source folder is listed from its manifest alone, and compiled from the package its source makes', async () => {
  const fake = compiler();
  const repo = folders('repo', [
    manifest('em/draw'),
    manifest('em/other-device', [`${B}-1.12`]),
    { ...manifest('em/patched'), runtime: false },
    manifest('digikit/debug', [], [], 'service'),
  ]);
  const lib = createLibrary({
    sources: [repo.source],
    blobs: memoryBlobStore(),
    compiler: async () => fake,
    dkmod: reader,
  });
  const entries = await lib.list(target());
  assert.deepEqual(
    entries.map((e) => [e.kind, e.id, e.compatibility.kind]),
    [
      ['folder', 'em/draw', 'ok'],
      ['folder', 'em/other-device', 'refused'],
      ['folder', 'digikit/debug', 'ok'],
    ],
    'run-time modules only (a tool module of type service is a .dkm and listed); patched-in modules are no listing; its scan is not read',
  );
  assert.deepEqual(repo.calls, ['manifests'], 'no packing, no scan, no read');
  assert.deepEqual(fake.calls, []);
  const module = await lib.compile(
    entries.find((e) => e.id === 'em/draw')!,
    target(),
  );
  assert.equal(module.id, 'em/draw');
  assert.deepEqual(repo.calls, ['manifests', 'package em/draw']);
  assert.deepEqual(fake.calls, [A]);
});

test('a manifest that needs a service nobody provides is refused at listing, with no compile', async () => {
  const fake = compiler();
  const repo = folders('repo', [
    manifest('em/needy', [], [{ service: 'ghost', min_version: '1.0.0' }]),
    manifest('em/free'),
  ]);
  const lib = createLibrary({
    sources: [repo.source],
    blobs: memoryBlobStore(),
    compiler: async () => fake,
    dkmod: reader,
  });
  const entries = await lib.list(target());
  assert.deepEqual(whys(entries.find((e) => e.id === 'em/needy')?.compatibility), ['service']);
  assert.equal(entries.find((e) => e.id === 'em/free')?.compatibility.kind, 'ok');
  assert.deepEqual(fake.calls, []);
});

test('the ids of a source of folders are the ones an import is checked against, without a package made', async () => {
  const repo = folders('repo', [manifest('em/draw')]);
  const added = memory('added');
  const lib = createLibrary({
    sources: [repo.source, added],
    blobs: memoryBlobStore(),
    dkmod: reader,
    refuseKnown: { devices: [A, B] },
  });
  await assert.rejects(lib.importFile(pkg('em/draw'), 'd.dkmod'), /em\/draw is already in the library/);
  assert.deepEqual(repo.calls, ['manifests']);
});

test('importing keeps a .dkm and a .dkmod and refuses anything else', async () => {
  const lib = createLibrary({ sources: [readOnly, memory('added')], blobs: memoryBlobStore(), dkmod: reader });
  assert.deepEqual(await lib.importFile(dkm('em/x'), 'x.dkm'), {
    kind: 'built',
    id: 'em/x',
    version: '0.1.2',
    name: 'x.dkm',
  });
  assert.deepEqual(await lib.importFile(pkg('em/y'), 'y.dkmod'), {
    kind: 'dkmod',
    id: 'em/y',
    version: '0.1.0',
    name: 'y.dkmod',
  });
  await assert.rejects(lib.importFile(new Uint8Array(8), 'junk.bin'), /not a \.dkm module file/);
  await assert.rejects(lib.importFile(new Uint8Array(8), 'junk.dkmod'), /not a valid \.dkmod/);
  const noReader = createLibrary({ sources: [memory('a')], blobs: memoryBlobStore() });
  await assert.rejects(noReader.importFile(pkg('em/y'), 'y.dkmod'), /no \.dkmod reader/);
  await assert.rejects(
    createLibrary({ sources: [readOnly], blobs: memoryBlobStore() }).importFile(dkm('em/x'), 'x.dkm'),
    /takes no imported files/,
  );
});

test('an imported file is listed and a removed one is gone', async () => {
  const lib = createLibrary({ sources: [memory('added')], blobs: memoryBlobStore() });
  await lib.importFile(dkm('em/x'), 'x.dkm');
  const [entry] = await lib.list(target());
  assert.equal(entry?.id, 'em/x');
  await lib.remove(entry!);
  assert.deepEqual(await lib.list(target()), []);
  await assert.rejects(
    createLibrary({ sources: [readOnly], blobs: memoryBlobStore() }).remove({ source: 'ro', path: 'x' }),
    /cannot be removed/,
  );
});

test('removing a package deletes its cached builds', async () => {
  const blobs = memoryBlobStore();
  const fake = compiler();
  const lib = createLibrary({ sources: [memory('added')], blobs, compiler: async () => fake, dkmod: reader });
  await lib.importFile(pkg('em/y'), 'y.dkmod');
  const [entry] = await lib.list(target());
  await lib.compile(entry!, target());
  assert.equal(fake.calls.length, 1);
  await lib.remove(entry!);
  await lib.importFile(pkg('em/y'), 'y.dkmod');
  await lib.compile((await lib.list(target()))[0]!, target());
  assert.deepEqual(fake.calls, [A, A], 'the same package builds again after its removal');
});

test('with refuseKnown an import whose module id is in the library is refused and kept nowhere; another id is taken', async () => {
  const added = memory('added');
  const { keep: _keep, ...shipped } = memory('shipped', { [`${A}/x.dkm`]: dkm('em/x') }); // a source that takes no imports
  const lib = createLibrary({
    sources: [shipped, added],
    blobs: memoryBlobStore(),
    dkmod: reader,
    refuseKnown: { devices: [A, B] },
  });
  await assert.rejects(
    lib.importFile(pkg('em/x'), 'x.dkmod'),
    /x\.dkmod was not added: em\/x is already in the library/,
  );
  await assert.rejects(
    lib.importFile(dkm('em/x'), 'other.dkm'),
    (e) => e instanceof AlreadyInLibraryError && e.id === 'em/x',
  );
  assert.deepEqual(await added.scan(A), []);
  await lib.importFile(pkg('em/y'), 'y.dkmod');
  await assert.rejects(lib.importFile(pkg('em/y'), 'y2.dkmod'), /em\/y is already in the library/);
  assert.deepEqual(
    (await added.scan(A)).map((f) => f.path),
    ['y.dkmod'],
  );
});
