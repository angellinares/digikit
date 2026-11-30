// Files for the tests of the library model: a `.dkm` with a header (and table), a `.dkmod` as the JSON of what the reader returns, a source over a map of
// files and a compiler that builds from the package id.
import { runtimeDeviceIds } from '../src/data/device-profiles.ts';
import { HEADER_BYTES, TABLE_MAGIC } from '@digi/dk-session';
import type { DkmodInfo, DkmodReader } from '../src/library/dkmod-reader.ts';
import { FakeCompiler } from '../src/library/fake-compiler.ts';
import type { LibrarySource } from '../src/library/library-source.ts';
import type { ManifestNeed, ModuleManifest } from '../src/library/manifest.ts';
import { nameHash } from '../src/modules/services.ts';

/** The two runtime devices of the registry, in registry order. */
export const [A, B] = runtimeDeviceIds as [string, string];

const u32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const u16 = (n: number) => [(n >>> 8) & 255, n & 255];

/** A .dkm with a header, and (unless `table` is false) the header table of this runtime with the hard needs `needs` (service names). */
export function dkm(
  name: string,
  opts: { table?: boolean; needs?: string[]; salt?: number; recordKind?: number } = {},
): Uint8Array {
  const needs = opts.needs ?? [];
  // a KEYS entry (tag 3) with one record of `recordKind`: what puts a module in a group of its own
  const entry =
    opts.recordKind !== undefined
      ? [...u16(3), ...u16(1), ...u32(12), ...u32(opts.recordKind), ...u32(1), ...u32(0)]
      : needs.length
        ? [
            ...u16(1),
            ...u16(needs.length),
            ...u32(12 * needs.length),
            ...needs.flatMap((n) => [...u32(nameHash(n)), ...u32(0), ...u32(1)]),
          ]
        : [];
  const table = [...u32(TABLE_MAGIC), ...u16(2), ...u16(entry.length ? 1 : 0), ...entry];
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

/** The manifest summary patchkit makes (`ManifestSummary`) for a module of these ports and needs. */
export const manifest = (
  id: string,
  ports: string[] = [`${A}-1.17`, `${B}-1.12`],
  needs: ManifestNeed[] = [],
  type = 'raw',
): ModuleManifest => ({ id, version: '0.1.0', type, ports, needs, requires: [], runtime: true });

/** A `.dkmod` for the tests is the JSON of what the reader returns; a file that is not JSON is no package. */
export const pkg = (
  id: string,
  ports: string[] = [`${A}-1.17`, `${B}-1.12`],
  extra = '',
  needs: ManifestNeed[] = [],
): Uint8Array => {
  const info: DkmodInfo = {
    id,
    version: '0.1.0',
    author: 'em',
    type: 'machine',
    page_sha256: null,
    files: [],
    manifest: manifest(id, ports, needs, 'machine'),
    module_toml: `[module]\nid = "${id}"\nports = [${ports.map((p) => `"${p}"`).join(', ')}]\n${extra}`,
  };
  return new TextEncoder().encode(JSON.stringify(info));
};
/** A package that carries a Workbench page (its sha256 is the one the fake page reader of a test returns). */
export const pagedPkg = (id: string, author = 'em'): Uint8Array =>
  new TextEncoder().encode(
    JSON.stringify({ ...JSON.parse(new TextDecoder().decode(pkg(id))), author, page_sha256: 'page-hash' }),
  );
export const reader: DkmodReader = {
  read(bytes) {
    try {
      return JSON.parse(new TextDecoder().decode(bytes)) as DkmodInfo;
    } catch {
      throw new Error('not a zip');
    }
  },
};

/** A source over a map of files, with `keep` and `remove`. */
export function memory(id: string, files: Record<string, Uint8Array> = {}): LibrarySource {
  const m = new Map(Object.entries(files));
  return {
    id,
    scan: async () => [...m].map(([path, b]) => ({ path, size: b.length })),
    read: async (_d, path) => m.get(path)!,
    keep: async (name, b) => (m.set(name, b), name),
    remove: async (path) => void m.delete(path),
  };
}
/** The compiler of the tests: the `.dkm` carries the package id; a package whose id has `bad` fails. */
export const compiler = (toolchainId = 'tc-1') =>
  new FakeCompiler({
    toolchainId,
    build: (b, device) => dkm(reader.read(b).id, { salt: device.length }),
    fail: (b) => (reader.read(b).id.includes('bad') ? 'error: no such symbol' : undefined),
  });

/**
 * A source of module folders (the repository): the manifests it lists, the `.dkmod` bytes `package` makes for an id, and the calls made to it. Its `scan` lists
 * what the repository holds besides modules (a service file), which the library must not turn into a module.
 */
export function folders(id: string, manifests: ModuleManifest[]) {
  const calls: string[] = [];
  const source: LibrarySource = {
    id,
    scan: async () => (calls.push('scan'), [{ path: 'fx.dks', size: 3 }]),
    read: async () => (calls.push('read'), new Uint8Array()),
    manifests: async () => (calls.push('manifests'), manifests),
    package: async (module) => (
      calls.push(`package ${module}`),
      pkg(module, manifests.find((m) => m.id === module)?.ports)
    ),
  };
  return { source, calls };
}
