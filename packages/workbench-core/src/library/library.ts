// The module library of an app: the built `.dkm` files and the imported `.dkmod` packages of its sources, each with its compatibility with a target.
// The desktop app and the site share this code; what differs is behind the arguments (sources, blob store, compiler, reader).
import { parse } from 'smol-toml';
import type { BlobStore } from '../blob-store.ts';
import { PORT_EXT, SERVICE_EXT, headerInfo, libraryModule } from '../modules/dktransfer.ts';
import type { Needs } from '../modules/fit.ts';
import { sha256Hex } from '../runtime/local-inputs.ts';
import { createBuildCache } from './build-cache.ts';
import { UNCHECKED, checkModules, refused, type Compatibility, type CompatibilityTarget } from './compatibility.ts';
import type { DkmodInfo, DkmodReader } from './dkmod-reader.ts';
import type { LibraryEntry } from './library-entry.ts';
import type { LibrarySource } from './library-source.ts';
import { CompileError, type ModuleCompiler } from './module-compiler.ts';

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
  /** The entries of every source for the target, each with its compatibility. A package is compiled for the device first (from the cache when it was built before). With `only`, just the entries of those sources (an import refreshes its own source and leaves the others unread). */
  list(target: LibraryTarget, only?: { sources: string[] }): Promise<LibraryEntry[]>;
  /** Keeps a `.dkm` or a `.dkmod` the user adds; throws a readable error for another file. */
  importFile(bytes: Uint8Array, name: string): Promise<ImportedFile>;
  /** Removes an imported file from its source; a package's cached builds go with it. */
  remove(entry: Pick<LibraryEntry, 'source' | 'path'> & { kind?: LibraryEntry['kind']; hash?: string }): Promise<void>;
}

export interface LibraryDeps {
  sources: LibrarySource[];
  /** Where the build cache lives (IndexedDB on the site, a folder-backed store on the desktop). */
  blobs: BlobStore;
  /** Without a compiler a package is listed `unchecked` and has no `.dkm`. */
  compiler?: ModuleCompiler;
  /** Without a reader a `.dkmod` cannot be imported and the files are left out of the list. */
  dkmod?: DkmodReader;
  /** The needs of a `.dkm` (`DkNeeds.of`); without it modules have none and no fit verdict. */
  needsOf?: (file: Uint8Array) => Needs | null;
  /**
   * Refuse an import whose module id is already in the library (`AlreadyInLibraryError`), as `patchkit dkmod import` refuses a known id without
   * `--replace`. The ids of the library are those of the files of every source for these devices.
   */
  refuseKnown?: { devices: string[] };
}

/** The device ids a package lists in `[module] ports` (`<id>-<firmware>` is device `<id>`); empty when it lists none (any device). */
function devicesOf(moduleToml: string): string[] {
  const ports = ((parse(moduleToml) as { module?: { ports?: unknown } }).module?.ports ?? []) as unknown[];
  return [...new Set(ports.filter((p): p is string => typeof p === 'string').map((p) => p.split('-')[0]!))];
}

type Pending = Omit<LibraryEntry, 'compatibility'> & { settled?: Compatibility };

export function createLibrary({ sources, blobs, compiler, dkmod, needsOf, refuseKnown }: LibraryDeps): Library {
  const cache = createBuildCache(blobs);

  /** The package's `.dkm` for the target's device: from the cache, else built and kept. */
  async function build(bytes: Uint8Array, hash: string, target: LibraryTarget): Promise<Uint8Array> {
    const parts = {
      dkmodHash: hash,
      device: target.device,
      runtimeVersion: target.runtimeVersion,
      sdkVersion: target.sdkVersion,
      toolchainId: compiler!.toolchainId,
    };
    const have = await cache.get(parts);
    if (have) return have;
    const { dkm } = await compiler!.compile(bytes, target.device);
    await cache.put(parts, dkm);
    return dkm;
  }

  async function packageEntry(
    source: LibrarySource,
    path: string,
    bytes: Uint8Array,
    info: DkmodInfo,
    target: LibraryTarget,
  ): Promise<Pending> {
    const hash = await sha256Hex(bytes);
    const devices = devicesOf(info.module_toml);
    const entry: Pending = {
      kind: 'dkmod',
      id: info.id,
      version: info.version,
      hash,
      devices,
      source: source.id,
      path,
      dkmod: info,
    };
    if (devices.length && !devices.includes(target.device))
      return {
        ...entry,
        settled: refused({ why: 'device', text: `${info.id} is for ${devices.join(', ')}, not ${target.device}` }),
      };
    if (!compiler) return { ...entry, settled: UNCHECKED };
    try {
      const module = await libraryModule(await build(bytes, hash, target), needsOf);
      return module
        ? { ...entry, module }
        : { ...entry, settled: refused({ why: 'compile', text: 'the compiler produced no .dkm file' }) };
    } catch (e) {
      if (!(e instanceof CompileError)) throw e;
      return { ...entry, settled: refused({ why: 'compile', text: e.message }) };
    }
  }

  /** The module ids of the files in the library (built files by their header, packages by their manifest). */
  async function knownIds(devices: string[]): Promise<Set<string>> {
    const ids = new Set<string>();
    for (const source of sources) {
      if (source.knownIds) {
        for (const id of await source.knownIds()) ids.add(id);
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
            pending.push(await packageEntry(source, f.path, bytes, info, target));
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
        pending.filter((p) => !p.settled && p.module).map((p) => ({ id: p.id, bytes: p.module!.bytes })),
        target.check,
      );
      return pending.map(({ settled, ...p }) => ({ ...p, compatibility: settled ?? checked.get(p.id) ?? UNCHECKED }));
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
