// The Transfer library of an app on the library model (library.ts): the repository's built files (when the edition lists them), the `.dkm` and `.dkmod`
// files the user imported, and the build of each package for the device. Transfer sees `TransferLibrary`: a list of files and their bytes. A package
// is listed under its own path with the `.dkm` it compiled to as its bytes, so the pane, the compatibility checks and the install work as for any
// built file and install transfers only the `.dkm`; the services and port files come from the repository's library as before.
import type { BlobStore } from '../blob-store.ts';
import {
  createImportedPageLoader,
  type ImportedPage,
  type ImportedPageDeps,
} from '../module-ui/imported-page-loader.ts';
import { PORT_EXT, SERVICE_EXT } from '../modules/dktransfer.ts';
import type { Needs } from '../modules/fit.ts';
import type { Group } from '../modules/module-path.ts';
import type { LibraryFile, TransferLibrary } from '../transfer/env.ts';
import type { DkmodReader } from './dkmod-reader.ts';
import type { LibraryEntry } from './library-entry.ts';
import { AlreadyInLibraryError, createLibrary, type Library } from './library.ts';
import type { LibrarySource } from './library-source.ts';
import type { ModuleCompiler } from './module-compiler.ts';
import { transferLibrarySource } from './transfer-source.ts';

export interface ModulesTransferDeps {
  /** The app's library of built files, services and port files; resolves to undefined in an edition that lists no repository modules. Asked once. */
  base: () => Promise<TransferLibrary | undefined>;
  /** The module ids of the repository's manifests, read without building the library (the developer edition packs it on every scan); absent: the duplicate check scans the base. */
  baseIds?: () => Promise<string[]>;
  /** The files the user imported. */
  imported: LibrarySource;
  /** Where the build cache lives. */
  blobs: BlobStore;
  /** The `.dkmod` reader, the needs reader and the compiler; no compiler where the toolchain is not available. Asked once, at the first use. */
  load: () => Promise<{
    dkmod: DkmodReader & { page?(bytes: Uint8Array): Uint8Array };
    needsOf?: (file: Uint8Array) => Needs | null;
    compiler?: ModuleCompiler;
  }>;
  /** What loads the page of an imported package (the app's blob URLs, `import()` and hash); absent where the app runs no imported pages. */
  pages?: Pick<ImportedPageDeps, 'sha256' | 'blobs' | 'importModule'>;
  /** The versions of the runtime and the SDK that a build for the device is made against (they key the build cache). */
  versions: (device: string) => Promise<{ runtimeVersion: string; sdkVersion: string }>;
  /** The device ids a package is compiled for when it is imported. */
  devices: string[];
  /** What the page says while the repository's library of a device is read (the developer edition builds it there); default "Reading the library…". */
  baseNote?: (device: string) => string;
  /** A package that does not build for the device: what the app tells the user (a log entry). */
  buildFailed: (device: string, entry: LibraryEntry, text: string) => void;
}

const isProvider = (path: string) => path.endsWith(SERVICE_EXT) || path.endsWith(PORT_EXT);

export function modulesTransferLibrary(deps: ModulesTransferDeps): TransferLibrary {
  /** The files each device's last scan of the repository's library gave: its services and port files come from there. */
  const repoScans = new Map<string, LibraryFile[]>();
  /** The bytes of the modules of the last list, by device and path. */
  const bytes = new Map<string, Uint8Array>();
  /** The imported entries of the last list, by path (what Remove acts on). */
  const importedEntries = new Map<string, LibraryEntry>();
  /** The packages already reported as not building (device and hash), so a list that is read again does not repeat the entry. */
  const told = new Set<string>();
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
        compiler: ModuleCompiler | undefined;
        dkmod: DkmodReader & { page?(bytes: Uint8Array): Uint8Array };
      }>
    | undefined;

  const start = () => {
    ready ??= (async () => {
      base = await deps.base();
      const { dkmod, needsOf, compiler } = await deps.load();
      const sources: LibrarySource[] = [];
      if (base) {
        const repo = transferLibrarySource('repo', base);
        sources.push({
          ...repo,
          ...(deps.baseIds ? { knownIds: deps.baseIds } : {}),
          scan: async (device) => {
            const files = await noting(deps.baseNote?.(device) ?? 'Reading the library…', () => repo.scan(device));
            repoScans.set(device, files);
            return files;
          },
        });
      }
      sources.push(deps.imported);
      const library = createLibrary({
        sources,
        blobs: deps.blobs,
        dkmod,
        refuseKnown: { devices: deps.devices },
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

  /** The entries for the device, with the packages that do not build reported. */
  async function entries(device: string, report: boolean, only?: { sources: string[] }): Promise<LibraryEntry[]> {
    const { library } = await start();
    const list = await library.list({ device, ...(await deps.versions(device)) }, only);
    if (report)
      for (const e of list)
        if (e.compatibility.kind === 'refused')
          for (const r of e.compatibility.reasons)
            if (r.why === 'compile' && !told.has(`${device}:${e.hash}`)) {
              told.add(`${device}:${e.hash}`);
              deps.buildFailed(device, e, r.text);
            }
    return list;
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
      const list = await entries(device, true);
      for (const e of list) if (e.source === deps.imported.id) importedEntries.set(e.path, e);
      const files = (repoScans.get(device) ?? []).filter((f) => isProvider(f.path));
      for (const e of list) {
        if (!e.module) {
          // a package that does not build is a row that cannot be installed; one for another device is not listed
          const failed = compileLog(e);
          if (failed !== undefined)
            files.push({
              path: e.path,
              size: 0,
              compileFailed: { id: e.id, version: e.version, group: groupOfType(e.dkmod?.type), log: failed },
            });
          continue;
        }
        bytes.set(`${device}:${e.path}`, e.module.bytes);
        files.push({ path: e.path, size: e.module.file_size });
      }
      return files;
    },
    async read(device, path) {
      const have = bytes.get(`${device}:${path}`);
      if (have) return have;
      await start();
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
          if (f.name.endsWith('.dkmod') && !compiler) {
            lines.push(`${f.name} was not added: the module compiler is not available in this app`);
            continue;
          }
          try {
            say(`Adding ${f.name}…`);
            const added = await library.importFile(f.data, f.name);
            lines.push(`Added ${f.name} (${added.id} ${added.version}) to the list`);
            if (added.pageAuthor !== undefined)
              lines.push(
                `${f.name} includes a Workbench page from ${added.pageAuthor}. It runs with Workbench's access.`,
              );
            if (added.kind === 'dkmod')
              // compile for every device now: a package that does not build is told at import, and the builds are cached for the list
              for (const device of deps.devices) {
                say(`Compiling ${f.name} for ${device}…`);
                // only the imported source: the repository's library is no part of an import
                await entries(device, false, { sources: [deps.imported.id] }).then((list) =>
                  report(list, f.name, device, lines),
                );
              }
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

/** The compiler's log of an entry that did not compile (undefined: it did, or was not tried, or is for another device). */
function compileLog(e: LibraryEntry): string | undefined {
  if (e.compatibility.kind !== 'refused') return undefined;
  return e.compatibility.reasons.find((r) => r.why === 'compile')?.text;
}

const GROUPS: Record<string, Group> = { machine: 'Machines', effect: 'Effects', filter: 'Filters', lfo: 'LFO shapes' };

/** The Transfer group of a package by its manifest type (anything else is a tool). */
function groupOfType(type: string | undefined): Group {
  return GROUPS[(type ?? '').toLowerCase()] ?? 'Tools';
}

/** The lines for a just imported package that does not build for `device`. */
function report(list: LibraryEntry[], name: string, device: string, lines: string[]): void {
  for (const e of list.filter(
    (x) => x.kind === 'dkmod' && x.path.endsWith(`/${name}`) && x.compatibility.kind === 'refused',
  ))
    if (e.compatibility.kind === 'refused')
      for (const r of e.compatibility.reasons)
        if (r.why === 'compile') lines.push(`${name} does not build for ${device}: ${r.text}`);
}
