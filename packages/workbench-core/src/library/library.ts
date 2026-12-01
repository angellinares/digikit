// The module library of an app: the built `.dkm` files, the imported `.dkmod` packages and the module folders of its sources, each with its compatibility with
// a target. A package or folder is listed from its manifest alone; `compile` makes its `.dkm` for the device when it is installed.
// The desktop app and the site share this code; what differs is behind the arguments (sources, blob store, compiler, reader).
import type { BlobStore } from '../blob-store.ts';
import { PORT_EXT, SERVICE_EXT, headerInfo, libraryModule, type LibraryModule } from '../modules/dktransfer.ts';
import type { Needs } from '../modules/fit.ts';
import { sha256Hex } from '../runtime/local-inputs.ts';
import { createBuildCache } from './build-cache.ts';
import {
  UNCHECKED,
  checkModules,
  needsOfManifest,
  refused,
  type Checked,
  type Compatibility,
  type CompatibilityTarget,
} from './compatibility.ts';
import type { DkmodInfo, DkmodReader } from './dkmod-reader.ts';
import type { LibraryEntry } from './library-entry.ts';
import { manifestDevices, type ModuleManifest } from './manifest.ts';
import type { LibrarySource } from './library-source.ts';
import { CompileError, type CompilerProvider, type ModuleCompiler } from './module-compiler.ts';
import type { Group } from '../modules/module-path.ts';

/** What the library asks of the target: which device, and the versions the build cache keys on. */
export interface LibraryTarget {
  /** The device id (`[device] short` of a `devices/*.toml` file). */
  device: string;
  runtimeVersion: string;
  sdkVersion: string;
  /** What the checks need of the runtime; without it every entry is `unchecked`. */
  check?: CompatibilityTarget;
}

/** A file the library took: what the app tells the user. */
export interface ImportedFile {
  kind: 'built' | 'dkmod';
  id: string;
  version: string;
  name: string;
  /** A package that carries a Workbench page: its author, whom the notice names. */
  pageAuthor?: string;
}

/** An imported file whose module id is already in the library (`LibraryDeps.refuseKnown`). */
export class AlreadyInLibraryError extends Error {
  constructor(
    readonly id: string,
    name: string,
  ) {
    super(`${name} was not added: ${id} is already in the library`);
    this.name = 'AlreadyInLibraryError';
  }
}

export interface Library {
  /** The entries of every source for the target, each with its compatibility. Nothing is packed or compiled: a package or folder is listed from its manifest (id, version, type, devices, needs). With `only`, just the entries of those sources (an import refreshes its own source and leaves the others unread). */
  list(target: LibraryTarget, only?: { sources: string[] }): Promise<LibraryEntry[]>;
  /**
   * The `.dkm` of an entry for the target's device: a built file as it is; a package or folder compiled by the compiler (from the build cache when the same
   * package was built for this device, runtime, SDK and toolchain before). Throws `CompileError` with the toolchain's log when it does not build.
   */
  compile(entry: LibraryEntry, target: LibraryTarget): Promise<LibraryModule>;
  /**
   * The group (the folder of its card path) of a module compiled for the device before, from the records of its `.dkm`: the rule the card path has once it is
   * installed (`modulePath(id, groupOf(file))`), which the manifest's type does not always give. Undefined until the module was compiled.
   */
  compiledGroup(device: string, id: string): Promise<Group | undefined>;
  /** The size of the `.dkm` of the last build of a module for the device (the cached build), or undefined until it was compiled. */
  compiledSize(device: string, id: string): Promise<number | undefined>;
  /** Keeps a `.dkm` or a `.dkmod` the user adds; throws a readable error for another file. */
  importFile(bytes: Uint8Array, name: string): Promise<ImportedFile>;
  /** Removes an imported file from its source; a package's cached builds go with it. */
  remove(entry: Pick<LibraryEntry, 'source' | 'path'> & { kind?: LibraryEntry['kind']; hash?: string }): Promise<void>;
}

export interface LibraryDeps {
  sources: LibrarySource[];
  /** Where the build cache lives (IndexedDB on the site, a folder-backed store on the desktop). */
  blobs: BlobStore;
  /** Without a compiler `compile` of a package or folder fails with a message. */
  compiler?: CompilerProvider;
  /** Without a reader a `.dkmod` cannot be imported and the files are left out of the list. */
  dkmod?: DkmodReader;
  /** The needs of a `.dkm` (`DkNeeds.of`); without it modules have none and no fit verdict. */
  needsOf?: (file: Uint8Array) => Needs | null;
  /**
   * Refuse an import whose module id is already in the library (`AlreadyInLibraryError`), as `patchkit dkmod import` refuses a known id without
   * `--replace`. The ids of the library are those of the files of every source for these devices.
   */
  refuseKnown?: { devices: string[] };
  /** Where the address map of a compiled module goes (the desktop keeps it beside the library for the profiler and the logs): device, module id, the map's JSON. */
  keepMap?: (device: string, id: string, addrmap: string) => Promise<void>;
}

/** An entry before its compatibility: `settled` when the entry alone decides it (another device), `needs` for a source module the checks resolve with the built files. */
type Pending = Omit<LibraryEntry, 'compatibility'> & { settled?: Compatibility; checked?: Checked };

const GROUP_KEY = (device: string, id: string) => `dkm-group/${device}/${id}`;
const SIZE_KEY = (device: string, id: string) => `dkm-size/${device}/${id}`;

export function createLibrary({
  sources,
  blobs,
  compiler,
  dkmod,
  needsOf,
  refuseKnown,
  keepMap,
}: LibraryDeps): Library {
  const cache = createBuildCache(blobs);

  /** The package's `.dkm` for the target's device: from the cache, else built and kept. */
  async function build(
    bytes: Uint8Array,
    hash: string,
    target: LibraryTarget,
    compiler: ModuleCompiler,
  ): Promise<{ dkm: Uint8Array; addrmap?: string }> {
    const parts = {
      dkmodHash: hash,
      device: target.device,
      runtimeVersion: target.runtimeVersion,
      sdkVersion: target.sdkVersion,
      toolchainId: compiler.toolchainId,
    };
    const have = await cache.get(parts);
    if (have) return have;
    const { dkm, addrmap } = await compiler.compile(bytes, target.device);
    const built = { dkm, ...(addrmap !== undefined ? { addrmap } : {}) };
    await cache.put(parts, built);
    return built;
  }

  /** The listing of a source module (a package or folder): what its manifest says, and whether it is for the target's device. */
  function sourceEntry(
    base: Omit<LibraryEntry, 'compatibility' | 'devices' | 'manifest' | 'id' | 'version'>,
    manifest: ModuleManifest,
    target: LibraryTarget,
  ): Pending {
    const devices = manifestDevices(manifest);
    const entry: Pending = { ...base, id: manifest.id, version: manifest.version, devices, manifest };
    if (devices.length && !devices.includes(target.device))
      return {
        ...entry,
        settled: refused({ why: 'device', text: `${manifest.id} is for ${devices.join(', ')}, not ${target.device}` }),
      };
    return { ...entry, checked: { id: manifest.id, needs: needsOfManifest(manifest.needs) } };
  }

  /** The module ids of the files in the library (built files by their header, packages by their manifest). */
  async function knownIds(devices: string[]): Promise<Set<string>> {
    const ids = new Set<string>();
    for (const source of sources) {
      if (source.manifests) {
        for (const m of await source.manifests()) ids.add(m.id);
        continue;
      }
      for (const device of devices)
        for (const f of await source.scan(device)) {
          if (f.path.endsWith(SERVICE_EXT) || f.path.endsWith(PORT_EXT)) continue;
          const bytes = await source.read(device, f.path);
          if (f.path.endsWith('.dkmod')) {
            try {
              if (dkmod) ids.add(dkmod.read(bytes).id);
            } catch {
              // not a package: no id
            }
          } else {
            const h = headerInfo(bytes);
            if (h) ids.add(h.name);
          }
        }
    }
    return ids;
  }

  return {
    async list(target, only) {
      const pending: Pending[] = [];
      for (const source of sources) {
        if (only && !only.sources.includes(source.id)) continue;
        if (source.manifests) {
          // module folders: from the manifests; the files of the source are its services and port files, which are no modules
          for (const m of await source.manifests()) {
            if (!m.runtime) continue;
            pending.push(sourceEntry({ kind: 'folder', hash: '', source: source.id, path: `${m.id}.dkm` }, m, target));
          }
          continue;
        }
        for (const f of await source.scan(target.device)) {
          if (f.path.endsWith(SERVICE_EXT) || f.path.endsWith(PORT_EXT)) continue;
          const bytes = await source.read(target.device, f.path);
          if (f.path.endsWith('.dkmod')) {
            if (!dkmod) continue;
            let info: DkmodInfo;
            try {
              info = dkmod.read(bytes);
            } catch {
              continue; // not a package: left out of the list
            }
            const manifest = info.manifest ?? {
              id: info.id,
              version: info.version,
              type: info.type,
              ports: [],
              needs: [],
              requires: [],
              runtime: true,
            };
            pending.push({
              ...sourceEntry(
                { kind: 'dkmod', hash: await sha256Hex(bytes), source: source.id, path: f.path },
                manifest,
                target,
              ),
              dkmod: info,
            });
            continue;
          }
          const module = await libraryModule(bytes, needsOf);
          if (module)
            pending.push({
              kind: 'built',
              id: module.id,
              version: module.version,
              hash: module.hash,
              devices: [target.device],
              source: source.id,
              path: f.path,
              module,
            });
        }
      }
      // the service resolution looks at all modules together
      const checked = checkModules(
        pending.flatMap((p) =>
          p.settled ? [] : p.module ? [{ id: p.id, bytes: p.module.bytes }] : p.checked ? [p.checked] : [],
        ),
        target.check,
      );
      return pending.map(({ settled, checked: _c, ...p }) => ({
        ...p,
        compatibility: settled ?? checked.get(p.id) ?? UNCHECKED,
      }));
    },

    async compile(entry, target) {
      if (entry.module) return entry.module;
      const toolchain = await compiler?.();
      if (!toolchain) throw new CompileError('the module compiler is not available in this app');
      const source = sources.find((s) => s.id === entry.source);
      if (!source) throw new Error(`${entry.id}: its source ${entry.source} is gone`);
      const bytes =
        entry.kind === 'folder'
          ? await (source.package ?? (() => Promise.reject(new Error(`${source.id} cannot package ${entry.id}`))))(
              entry.id,
            )
          : await source.read(target.device, entry.path);
      const built = await build(bytes, await sha256Hex(bytes), target, toolchain);
      const module = await libraryModule(built.dkm, needsOf);
      if (!module) throw new CompileError(`the compiler produced no .dkm file for ${entry.id}`);
      await blobs.put(GROUP_KEY(target.device, entry.id), new TextEncoder().encode(module.group));
      await blobs.put(SIZE_KEY(target.device, entry.id), new TextEncoder().encode(String(module.file_size)));
      // the map goes where the app reads module symbols, for a build from the cache too (the app may not have it yet)
      if (built.addrmap !== undefined) await keepMap?.(target.device, entry.id, built.addrmap);
      return module;
    },

    async compiledGroup(device, id) {
      const raw = await blobs.get(GROUP_KEY(device, id));
      return raw ? (new TextDecoder().decode(raw) as Group) : undefined;
    },

    async compiledSize(device, id) {
      const raw = await blobs.get(SIZE_KEY(device, id));
      const n = raw ? Number(new TextDecoder().decode(raw)) : NaN;
      return Number.isFinite(n) && n > 0 ? n : undefined;
    },

    async importFile(bytes, name) {
      const source = sources.find((s) => s.keep);
      if (!source) throw new Error('This library takes no imported files.');
      let imported: ImportedFile;
      if (name.endsWith('.dkmod')) {
        if (!dkmod) throw new Error(`${name} cannot be read here: no .dkmod reader.`);
        let info: DkmodInfo;
        try {
          info = dkmod.read(bytes);
        } catch (e) {
          throw new Error(`${name} is not a valid .dkmod: ${e instanceof Error ? e.message : String(e)}`);
        }
        imported = {
          kind: 'dkmod',
          id: info.id,
          version: info.version,
          name,
          ...(info.page_sha256 ? { pageAuthor: info.author } : {}),
        };
      } else {
        const h = headerInfo(bytes);
        if (!h) throw new Error(`${name} is not a .dkm module file.`);
        imported = { kind: 'built', id: h.name, version: h.version, name };
      }
      if (refuseKnown && (await knownIds(refuseKnown.devices)).has(imported.id))
        throw new AlreadyInLibraryError(imported.id, name);
      await source.keep!(name, bytes);
      return imported;
    },

    async remove({ source, path, kind, hash }) {
      const s = sources.find((x) => x.id === source);
      if (!s?.remove) throw new Error(`The files of ${source} cannot be removed.`);
      await s.remove(path);
      if (kind === 'dkmod' && hash) await cache.forget(hash);
    },
  };
}
