// The Transfer library of an app on the library model (library.ts): the repository's modules (when the edition lists them), the `.dkm` and `.dkmod`
// files the user imported. Transfer sees `TransferLibrary`: a list of files and their bytes. A repository module or package is listed from its manifest
// (`LibraryFile.uncompiled`: no packing, no compiling) and compiled for the device when `read` is asked for it, which the install does for the ticked
// modules only; the services and port files come from the repository's library as before.
import type { BlobStore } from '../blob-store.ts';
import {
  createImportedPageLoader,
  type ImportedPage,
  type ImportedPageDeps,
} from '../module-ui/imported-page-loader.ts';
import { PORT_EXT, SERVICE_EXT } from '../modules/dktransfer.ts';
import type { Needs } from '../modules/fit.ts';
import type { Group } from '../modules/module-path.ts';
import type { ModuleManifest } from './manifest.ts';
import type { LibraryFile, TransferLibrary } from '../transfer/env.ts';
import type { DkmodReader } from './dkmod-reader.ts';
import type { LibraryEntry } from './library-entry.ts';
import { AlreadyInLibraryError, createLibrary, type Library } from './library.ts';
import type { LibrarySource } from './library-source.ts';
import type { CompilerProvider } from './module-compiler.ts';
import { transferLibrarySource } from './transfer-source.ts';

export interface ModulesTransferDeps {
  /** The app's library of built files, services and port files; resolves to undefined in an edition that lists no repository modules. Asked once. */
  base: () => Promise<TransferLibrary | undefined>;
  /**
   * The repository's modules, from their manifests alone and as `.dkmod` bytes for the compiler (the developer edition); absent: `base` lists built `.dkm`
   * files as before. Its ids are the ones an import is checked against.
   */
  repoModules?: {
    manifests: () => Promise<ModuleManifest[]>;
    package: (id: string) => Promise<Uint8Array>;
  };
  /** The files the user imported. */
  imported: LibrarySource;
  /** Where the build cache lives. */
  blobs: BlobStore;
  /** The `.dkmod` reader, the needs reader and the compiler; no compiler where the toolchain is not available. Asked once, at the first use; `note` shows a line in the list's progress text (the compiler waiting for the toolchain build). */
  load: (note: (text: string | undefined) => void) => Promise<{
    dkmod: DkmodReader & { page?(bytes: Uint8Array): Uint8Array };
    needsOf?: (file: Uint8Array) => Needs | null;
    compiler?: CompilerProvider;
  }>;
  /** What loads the page of an imported package (the app's blob URLs, `import()` and hash); absent where the app runs no imported pages. */
  pages?: Pick<ImportedPageDeps, 'sha256' | 'blobs' | 'importModule'>;
  /** The versions of the runtime and the SDK that a build for the device is made against (they key the build cache). */
  versions: (device: string) => Promise<{ runtimeVersion: string; sdkVersion: string }>;
  /** The device ids a package is compiled for when it is imported. */
  devices: string[];
  /** Where the address map of a compiled module is kept (`LibraryDeps.keepMap`). */
  keepMap?: (device: string, id: string, addrmap: string) => Promise<void>;
  /** What the page says while the repository's services and port files of a device are read; default "Reading the library…". */
  baseNote?: (device: string) => string;
}

const isProvider = (path: string) => path.endsWith(SERVICE_EXT) || path.endsWith(PORT_EXT);

export function modulesTransferLibrary(deps: ModulesTransferDeps): TransferLibrary {
  /** The files each device's last scan of the repository's built library gave (no repository manifests): its services and port files come from there. */
  const repoScans = new Map<string, LibraryFile[]>();
  /** The bytes of the built modules of the last list, by device and path. */
  const bytes = new Map<string, Uint8Array>();
  /** The imported entries of the last list, by path (what Remove acts on). */
  const importedEntries = new Map<string, LibraryEntry>();
  /** The source modules of the last list, by device and path: what `read` compiles. */
  const uncompiled = new Map<string, LibraryEntry>();
  let base: TransferLibrary | undefined;
  let note: string | undefined;
  const listeners = new Set<(text: string | undefined) => void>();
  const say = (text: string | undefined) => {
    note = text;
    for (const l of listeners) l(text);
  };
  /** `work` with `text` shown while it runs. */
  const noting = async <T>(text: string, work: () => Promise<T>): Promise<T> => {
    const before = note;
    say(text);
    try {
      return await work();
    } finally {
      say(before);
    }
  };
  let ready:
    | Promise<{
        library: Library;
        compiler: CompilerProvider | undefined;
        dkmod: DkmodReader & { page?(bytes: Uint8Array): Uint8Array };
      }>
    | undefined;

  const start = () => {
    ready ??= (async () => {
      base = await deps.base();
      const { dkmod, needsOf, compiler } = await deps.load(say);
      const sources: LibrarySource[] = [];
      if (base) {
        const repo = transferLibrarySource('repo', base);
        sources.push(
          deps.repoModules
            ? { ...repo, manifests: deps.repoModules.manifests, package: deps.repoModules.package }
            : {
                ...repo,
                scan: async (device) => {
                  const files = await noting(deps.baseNote?.(device) ?? 'Reading the library…', () =>
                    repo.scan(device),
                  );
                  repoScans.set(device, files);
                  return files;
                },
              },
        );
      }
      sources.push(deps.imported);
      const library = createLibrary({
        sources,
        blobs: deps.blobs,
        dkmod,
        refuseKnown: { devices: deps.devices },
        ...(deps.keepMap ? { keepMap: deps.keepMap } : {}),
        ...(compiler ? { compiler } : {}),
        ...(needsOf ? { needsOf } : {}),
      });
      return { library, compiler, dkmod };
    })().catch((e) => {
      ready = undefined; // tried again at the next use
      throw e;
    });
    return ready;
  };

  /** The entries for the device (from the manifests: nothing is compiled). */
  async function entries(device: string, only?: { sources: string[] }): Promise<LibraryEntry[]> {
    const { library } = await start();
    return library.list({ device, ...(await deps.versions(device)) }, only);
  }

  /** The loaded pages by module id and package hash: a page is checked and imported once. */
  const pages = new Map<string, Promise<ImportedPage>>();

  return {
    ...(deps.pages
      ? {
          async importedPage(id: string) {
            const { dkmod } = await start();
            if (!dkmod.page) return undefined;
            const read = deps.imported.read;
            const loader = createImportedPageLoader({ ...deps.pages!, dkmod: { read: dkmod.read, page: dkmod.page } });
            for (const file of await deps.imported.scan(deps.devices[0] ?? '')) {
              if (!file.path.endsWith('.dkmod')) continue;
              const bytes = await read(deps.devices[0] ?? '', file.path);
              let info;
              try {
                info = dkmod.read(bytes);
              } catch {
                continue;
              }
              if (info.id !== id || !info.page_sha256) continue;
              const key = `${id}:${info.page_sha256}`;
              let page = pages.get(key);
              if (!page) {
                page = loader.load(bytes);
                pages.set(key, page);
                // a refused page is read again the next time (the file may have been replaced)
                page.catch(() => pages.delete(key));
              }
              return page;
            }
            return undefined;
          },
        }
      : {}),
    async scan(device) {
      const list = await entries(device);
      for (const e of list) if (e.source === deps.imported.id) importedEntries.set(e.path, e);
      const { library } = await start();
      // the repository's services and port files (its modules are entries of the list: manifests, or built files of its scan)
      const scanned = !base
        ? []
        : deps.repoModules
          ? await noting(deps.baseNote?.(device) ?? 'Reading the library…', () => base!.scan(device))
          : (repoScans.get(device) ?? []);
      const files = scanned.filter((f) => isProvider(f.path));
      for (const e of list) {
        if (e.compatibility.kind === 'refused' && e.compatibility.reasons.some((r) => r.why === 'device')) continue; // for another device: not listed
        if (e.module) {
          bytes.set(`${device}:${e.path}`, e.module.bytes);
          files.push({ path: e.path, size: e.module.file_size });
        } else if (e.manifest) {
          uncompiled.set(`${device}:${e.path}`, e);
          files.push({
            path: e.path,
            size: (await library.compiledSize(device, e.id)) ?? 0,
            // the group a compile gave (the records of the file: the card path's rule), else the manifest's type
            uncompiled: {
              id: e.id,
              version: e.version,
              group: (await library.compiledGroup(device, e.id)) ?? groupOfType(e.manifest.type),
              needs: e.manifest.needs,
              requires: e.manifest.requires,
            },
          });
        }
      }
      return files;
    },
    async read(device, path) {
      const { library } = await start();
      const entry = uncompiled.get(`${device}:${path}`);
      // the install asks for the ticked modules: compiled for the device here (the build cache answers a module built before)
      if (entry) return (await library.compile(entry, { device, ...(await deps.versions(device)) })).bytes;
      const have = bytes.get(`${device}:${path}`);
      if (have) return have;
      if (!base) throw new Error(`${path} is not in the library any more`);
      return base.read(device, path);
    },
    onNote(listener) {
      listeners.add(listener);
      listener(note);
      return () => void listeners.delete(listener);
    },
    removable: (path) => importedEntries.has(path),
    async removeFiles(paths) {
      const { library } = await start();
      const lines: string[] = [];
      for (const path of paths) {
        const e = importedEntries.get(path);
        if (!e) continue;
        await library.remove({ source: e.source, path: e.path, kind: e.kind, hash: e.hash });
        importedEntries.delete(path);
        lines.push(`Removed ${path.slice(path.lastIndexOf('/') + 1)}`);
      }
      return lines;
    },
    async addFiles(files) {
      const { library, compiler } = await noting('Preparing the module library…', start);
      const lines: string[] = [];
      try {
        for (const f of files) {
          if (f.name.endsWith('.dkmod')) {
            const reason = await noting('Checking the module compiler…', async () => {
              try {
                return (await compiler?.()) ? undefined : 'the module compiler is not available in this app';
              } catch (e) {
                return e instanceof Error ? e.message : String(e);
              }
            });
            if (reason) {
              lines.push(`${f.name} was not added: ${reason}`);
              continue;
            }
          }
          try {
            say(`Adding ${f.name}…`);
            const added = await library.importFile(f.data, f.name);
            lines.push(`Added ${f.name} (${added.id} ${added.version}) to the list`);
            if (added.pageAuthor !== undefined)
              lines.push(
                `${f.name} includes a Workbench page from ${added.pageAuthor}. It runs with Workbench's access.`,
              );
          } catch (e) {
            if (!(e instanceof AlreadyInLibraryError)) throw e;
            lines.push(e.message);
          }
        }
      } finally {
        say(undefined);
      }
      return lines;
    },
  };
}

const GROUPS: Record<string, Group> = {
  machine: 'Machines',
  fx: 'Effects',
  effect: 'Effects',
  filter: 'Filters',
  lfo: 'LFO shapes',
};

/** The Transfer group of a package by its manifest type (anything else is a tool). */
function groupOfType(type: string | undefined): Group {
  return GROUPS[(type ?? '').toLowerCase()] ?? 'Tools';
}
