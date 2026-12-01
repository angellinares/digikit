// The library of the site's Transfer page (pure apart from the two fetch functions it is given; apps/web/tests/web-library.test.ts): the modules the
// site ships (public/modules/index.json, made by scripts/gen-modules.mjs) with their prebuilt .dkm files per device, plus the .dkm files the user adds.
import { hexOf } from '@digi/dk-session';
import { headerInfo } from '@digi/workbench-core/modules/dktransfer.ts';
import { memoryBlobStore, type BlobStore } from '@digi/workbench-core/blob-store.ts';
import type { DkmodReader } from '@digi/workbench-core/library/dkmod-reader.ts';
import { sha256Hex } from '@digi/workbench-core/runtime/local-inputs.ts';
import { createLibrary, type Library } from '@digi/workbench-core/library/library.ts';
import type { LibrarySource } from '@digi/workbench-core/library/library-source.ts';
import type { CompilerProvider } from '@digi/workbench-core/library/module-compiler.ts';
import type { LibraryFile, TransferLibrary, TransferSource } from '@digi/workbench-core/transfer/env.ts';

export interface ShippedFile {
  file: string;
  size: number;
  sha256: string;
}
export interface ShippedModule {
  id: string;
  name: string;
  summary: string;
  kind: string;
  version: string;
  devices: Record<string, ShippedFile>;
  /** Source files, relative to the module (`module.toml`, `README.md`, `src/...`). */
  source: string[];
}

export function parseIndex(text: string): ShippedModule[] {
  const j = JSON.parse(text) as { modules?: ShippedModule[] };
  if (!Array.isArray(j.modules)) throw new Error('modules/index.json has no module list');
  return j.modules;
}

/** The `.dks` service files of the index, per device (an index without `services` has none). */
export function parseServices(text: string): Record<string, ShippedFile[]> {
  const j = JSON.parse(text) as { services?: Record<string, ShippedFile[]> };
  return j.services ?? {};
}

/** The `.dkport` port files of the index, per device (an index without `ports` has none). */
export function parsePorts(text: string): Record<string, ShippedFile[]> {
  const j = JSON.parse(text) as { ports?: Record<string, ShippedFile[]> };
  return j.ports ?? {};
}

export interface Fetchers {
  /** The bytes of a file under the site's modules folder (`<device>/<name>.dkm`, `index.json`). */
  bytes(path: string): Promise<Uint8Array>;
  /** The text of a file under it (`src/<author/name>/src/module.c`). */
  text(path: string): Promise<string>;
}

const USER = 'added/';

/** What the model of the library (workbench-core/src/library) needs besides the files; without a reader a `.dkmod` cannot be imported here. */
export interface WebLibraryOptions {
  blobs?: BlobStore;
  dkmod?: DkmodReader;
  compiler?: CompilerProvider;
  /**
   * The reader and the compiler, when they have to be loaded first (patchkit.wasm and the toolchain download on first use). Asked at the first
   * `.dkmod` the user adds or the first list; resolves to undefined where the toolchain is not available: the site then refuses a `.dkmod` with a message.
   */
  load?: () => Promise<{ dkmod: DkmodReader; compiler: CompilerProvider } | undefined>;
}

export function createWebLibrary(
  fetchers: Fetchers,
  options: WebLibraryOptions = {},
): { library: TransferLibrary; source: TransferSource; modules: Library } {
  let index:
    | Promise<{
        modules: ShippedModule[];
        services: Record<string, ShippedFile[]>;
        ports: Record<string, ShippedFile[]>;
      }>
    | undefined;
  const shipped = () => {
    index ??= fetchers
      .text('index.json')
      .then((text) => ({ modules: parseIndex(text), services: parseServices(text), ports: parsePorts(text) }))
      .catch((e) => {
        index = undefined; // tried again at the next read
        throw e;
      });
    return index;
  };
  // the modules of the last scan: `files` answers synchronously for the rows that are shown
  let known: ShippedModule[] = [];
  let knownServices: ShippedFile[] = [];
  let knownPorts: ShippedFile[] = [];
  const added = new Map<string, { data: Uint8Array; id: string }>();

  /** The files the site ships. */
  const shippedSource: LibrarySource = {
    id: 'shipped',
    async scan(device) {
      const shippedIndex = await shipped();
      known = shippedIndex.modules;
      knownServices = shippedIndex.services[device] ?? [];
      knownPorts = shippedIndex.ports[device] ?? [];
      const out: LibraryFile[] = [];
      for (const m of known) {
        const f = m.devices[device];
        if (f) out.push({ path: f.file, size: f.size });
      }
      // the .dks services the modules need, as built, and the port files of the firmware versions the site knows: the backend uploads them with the modules
      for (const f of [...knownServices, ...knownPorts]) out.push({ path: f.file, size: f.size });
      return out;
    },
    async read(_device, path) {
      const f = [...known.flatMap((m) => Object.values(m.devices)), ...knownServices, ...knownPorts].find(
        (x) => x.file === path,
      );
      const data = await fetchers.bytes(path);
      if (f && hexOf(new Uint8Array(await crypto.subtle.digest('SHA-256', data as BufferSource))) !== f.sha256)
        throw new Error(`${path} does not match modules/index.json: reload the page to get the current files`);
      return data;
    },
  };

  /** The files the user added (kept until the page is reloaded). */
  const addedSource: LibrarySource = {
    id: 'added',
    scan: async () => [...added].map(([name, a]) => ({ path: USER + name, size: a.data.length })),
    async read(_device, path) {
      const a = added.get(path.slice(USER.length));
      if (!a) throw new Error(`${path} is not in the list any more`);
      return a.data;
    },
    async keep(name, data) {
      added.set(name, { data, id: headerInfo(data)?.name ?? '' });
      return USER + name;
    },
    async remove(path) {
      added.delete(path.slice(USER.length));
    },
  };

  const deps = { sources: [shippedSource, addedSource], blobs: options.blobs ?? memoryBlobStore() };
  const plain = createLibrary({
    ...deps,
    ...(options.compiler ? { compiler: options.compiler } : {}),
    ...(options.dkmod ? { dkmod: options.dkmod } : {}),
  });
  // with `load`: the library that can read and compile packages, once it is there (undefined: the plain one stays)
  let loaded: Promise<Library | undefined> | undefined;
  const full = (): Promise<Library | undefined> => {
    if (!options.load) return Promise.resolve(undefined);
    loaded ??= options.load().then((l) => (l ? createLibrary({ ...deps, ...l }) : undefined));
    return loaded;
  };
  const modules: Library = {
    list: async (target) => ((await full()) ?? plain).list(target),
    compile: async (entry, target) => ((await full()) ?? plain).compile(entry, target),
    importFile: async (bytes, name) => ((await full()) ?? plain).importFile(bytes, name),
    remove: async (entry) => ((await full()) ?? plain).remove(entry),
    compiledGroup: async (device, id) => ((await full()) ?? plain).compiledGroup(device, id),
    compiledSize: async (device, id) => ((await full()) ?? plain).compiledSize(device, id),
  };

  const library: TransferLibrary = {
    async scan(device): Promise<LibraryFile[]> {
      const mine = new Set([...added.values()].map((a) => a.id));
      const out = await shippedSource.scan(device);
      // a file the user added with the same module id replaces the shipped one
      const replaced = new Set(known.filter((m) => mine.has(m.id)).map((m) => m.devices[device]?.file));
      const kept = out.filter((f) => !replaced.has(f.path));
      // the transfer list holds built files: a package is not one
      return [...kept, ...(await addedSource.scan(device)).filter((f) => !f.path.endsWith('.dkmod'))];
    },
    read: (device, path) => (path.startsWith(USER) ? addedSource.read(device, path) : shippedSource.read(device, path)),
    removable: (path) => path.startsWith(USER) && added.has(path.slice(USER.length)),
    async removeFiles(paths) {
      const lines: string[] = [];
      for (const path of paths) {
        const name = path.slice(USER.length);
        const a = path.startsWith(USER) ? added.get(name) : undefined;
        if (!a) continue;
        const isPackage = name.endsWith('.dkmod');
        await modules.remove({
          source: addedSource.id,
          path,
          kind: isPackage ? 'dkmod' : 'built',
          ...(isPackage ? { hash: await sha256Hex(a.data) } : {}),
        });
        lines.push(`Removed ${name}`);
      }
      return lines;
    },
    async addFiles(files) {
      const lines: string[] = [];
      for (const f of files) {
        if (f.name.endsWith('.dkmod') && !options.dkmod && !(await full())) {
          lines.push(`${f.name} was not added: Importing .dkmod files on the site is not supported yet`);
          continue;
        }
        const r = await modules.importFile(f.data, f.name);
        lines.push(`Added ${f.name} (${r.id} ${r.version}) to the list`);
      }
      return lines;
    },
  };

  const source: TransferSource = {
    files: (id) => known.find((m) => m.id === id)?.source ?? [],
    read: (id, path) => fetchers.text(`src/${id}/${path}`),
  };
  return { library, source, modules };
}
