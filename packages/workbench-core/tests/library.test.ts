// The library model (src/library): entries of built files and imported packages, their compatibility with a target, the build cache and import.
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { HEADER_BYTES, TABLE_MAGIC } from '@digi/dk-session';
import { memoryBlobStore } from '../src/blob-store.ts';
import type { DkmodInfo, DkmodReader } from '../src/library/dkmod-reader.ts';
import { FakeCompiler } from '../src/library/fake-compiler.ts';
import { createLibrary, type LibraryTarget } from '../src/library/library.ts';
import type { LibrarySource } from '../src/library/library-source.ts';
import { nameHash, type RuntimeIdentity } from '../src/modules/services.ts';

const u32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const u16 = (n: number) => [(n >>> 8) & 255, n & 255];

/** A .dkm with a header, and (unless `table` is false) the header table of this runtime with the hard needs `needs` (service names). */
function dkm(name: string, opts: { table?: boolean; needs?: string[]; salt?: number } = {}): Uint8Array {
  const needs = opts.needs ?? [];
  const entry = needs.length
    ? [
        ...u16(1),
        ...u16(needs.length),
        ...u32(12 * needs.length),
        ...needs.flatMap((n) => [...u32(nameHash(n)), ...u32(0), ...u32(1)]),
      ]
    : [];
  const table = [...u32(TABLE_MAGIC), ...u16(2), ...u16(needs.length ? 1 : 0), ...entry];
  const withTable = opts.table !== false;
  const f = new Uint8Array(HEADER_BYTES + (withTable ? table.length : 0));
  f.set([0x44, 0x4b, 0x4d, 0x46]);
  f.set(new TextEncoder().encode(name), 0x40);
  const d = new DataView(f.buffer);
  d.setUint32(0x34, 0x000102);
  d.setUint32(8, f.length);
  f[0x70] = opts.salt ?? 0;
  if (withTable) {
    d.setUint32(0x90, HEADER_BYTES);
    d.setUint32(0x94, table.length);
    f.set(table, HEADER_BYTES);
  }
  return f;
}

/** A `.dkmod` for the tests is the JSON of what the reader returns; a file that is not JSON is no package. */
const pkg = (id: string, ports: string[] = ['dt2-1.17', 'dn2-1.12'], extra = ''): Uint8Array => {
  const info: DkmodInfo = {
    id,
    version: '0.1.0',
    author: 'em',
    type: 'machine',
    page_sha256: null,
    files: [],
    module_toml: `[module]\nid = "${id}"\nports = [${ports.map((p) => `"${p}"`).join(', ')}]\n${extra}`,
  };
  return new TextEncoder().encode(JSON.stringify(info));
};
const reader: DkmodReader = {
  read(bytes) {
    try {
      return JSON.parse(new TextDecoder().decode(bytes)) as DkmodInfo;
    } catch {
      throw new Error('not a zip');
    }
  },
};

/** A source over a map of files, with `keep` and `remove`. */
function memory(id: string, files: Record<string, Uint8Array> = {}): LibrarySource {
  const m = new Map(Object.entries(files));
  return {
    id,
    scan: async () => [...m].map(([path, b]) => ({ path, size: b.length })),
    read: async (_d, path) => m.get(path)!,
    keep: async (name, b) => (m.set(name, b), name),
    remove: async (path) => void m.delete(path),
  };
}
const readOnly: LibrarySource = { id: 'ro', scan: async () => [], read: async () => new Uint8Array() };

const identity: RuntimeIdentity = { version: 0x010000, fingerprint: null, fw: null };
const target = (over: Partial<LibraryTarget> = {}): LibraryTarget => ({
  device: 'dt2',
  runtimeVersion: '1.0',
  sdkVersion: 's1',
  check: { identity, services: [], ports: [], runtimeServices: new Set() },
  ...over,
});
/** The compiler of the tests: the `.dkm` carries the package id; a package whose id has `bad` fails. */
const compiler = (toolchainId = 'tc-1') =>
  new FakeCompiler({
    toolchainId,
    build: (b, device) => dkm(reader.read(b).id, { salt: device.length }),
    fail: (b) => (reader.read(b).id.includes('bad') ? 'error: no such symbol' : undefined),
  });
const verdict = async (lib: ReturnType<typeof createLibrary>, id: string, t = target()) =>
  (await lib.list(t)).find((e) => e.id === id)?.compatibility;
const whys = (c: Awaited<ReturnType<typeof verdict>>) => (c?.kind === 'refused' ? c.reasons.map((r) => r.why) : []);

test('built files and packages are listed with kind, version and devices; services and port files are no modules', async () => {
  const lib = createLibrary({
    sources: [
      memory('a', {
        'dt2/x.dkm': dkm('em/x'),
        'dt2/s.dks': dkm('s'),
        'p.dkport': dkm('p'),
        'em-y.dkmod': pkg('em/y', ['dn2-1.12', 'dt2-1.17']),
      }),
    ],
    blobs: memoryBlobStore(),
    compiler: compiler(),
    dkmod: reader,
  });
  const entries = await lib.list(target());
  assert.deepEqual(
    entries.map((e) => [e.kind, e.id, e.version, e.devices]),
    [
      ['built', 'em/x', '0.1.2', ['dt2']],
      ['dkmod', 'em/y', '0.1.0', ['dn2', 'dt2']],
    ],
  );
  assert.ok(entries[1]!.module, 'the package has its build for the target');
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
    sources: [memory('a', { 'y.dkmod': pkg('em/y', ['dn2-1.12']) })],
    blobs: memoryBlobStore(),
    compiler: fake,
    dkmod: reader,
  });
  assert.deepEqual(whys(await verdict(lib, 'em/y')), ['device']);
  assert.deepEqual(fake.calls, []);
});

test('a package that does not compile is refused with the compiler log', async () => {
  const lib = createLibrary({
    sources: [memory('a', { 'b.dkmod': pkg('em/bad') })],
    blobs: memoryBlobStore(),
    compiler: compiler(),
    dkmod: reader,
  });
  assert.deepEqual(await verdict(lib, 'em/bad'), {
    kind: 'refused',
    reasons: [{ why: 'compile', text: 'error: no such symbol' }],
  });
});

test('entries are unchecked without a target to check against, and a package without a compiler', async () => {
  const lib = createLibrary({
    sources: [memory('a', { 'x.dkm': dkm('em/x'), 'y.dkmod': pkg('em/y') })],
    blobs: memoryBlobStore(),
    dkmod: reader,
  });
  assert.deepEqual(await verdict(lib, 'em/x', target({ check: undefined })), { kind: 'unchecked' });
  assert.deepEqual(await verdict(lib, 'em/y'), { kind: 'unchecked' });
});

test('a package is compiled once for the same device, runtime, SDK and toolchain', async () => {
  const fake = compiler();
  const lib = createLibrary({
    sources: [memory('a', { 'y.dkmod': pkg('em/y') })],
    blobs: memoryBlobStore(),
    compiler: fake,
    dkmod: reader,
  });
  await lib.list(target());
  await lib.list(target());
  assert.deepEqual(fake.calls, ['dt2']);
});

test('a change of device, runtime version, SDK version, toolchain or package builds again', async () => {
  const blobs = memoryBlobStore();
  const files = { 'y.dkmod': pkg('em/y') };
  const run = (c: FakeCompiler, t: LibraryTarget, f = files) =>
    createLibrary({ sources: [memory('a', f)], blobs, compiler: c, dkmod: reader }).list(t);
  const base = compiler();
  await run(base, target());
  assert.equal(base.calls.length, 1);
  await run(base, target({ device: 'dn2' }));
  await run(base, target({ runtimeVersion: '1.1' }));
  await run(base, target({ sdkVersion: 's2' }));
  assert.equal(base.calls.length, 4, 'each key part builds again');
  const other = compiler('tc-2');
  await run(other, target());
  assert.equal(other.calls.length, 1, 'another toolchain builds again');
  await run(base, target(), { 'y.dkmod': pkg('em/y', ['dt2-1.17'], '# changed\n') });
  assert.equal(base.calls.length, 5, 'another package file builds again');
  await run(base, target());
  assert.equal(base.calls.length, 5, 'the first build is still cached');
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
  const lib = createLibrary({ sources: [memory('added')], blobs, compiler: fake, dkmod: reader });
  await lib.importFile(pkg('em/y'), 'y.dkmod');
  const [entry] = await lib.list(target());
  assert.equal(fake.calls.length, 1);
  await lib.remove(entry!);
  await lib.importFile(pkg('em/y'), 'y.dkmod');
  await lib.list(target());
  assert.deepEqual(fake.calls, ['dt2', 'dt2'], 'the same package builds again after its removal');
});
