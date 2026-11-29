// Where library files come from: a folder of built modules, the files a site ships, the files a user added. Each app gives the library its own sources
// (the existing `TransferLibrary` of the desktop and of the site, wrapped by `transferLibrarySource`).
import type { ModuleManifest } from './manifest.ts';

/** A file of a source: its path in the source and its size. */
export interface SourceFile {
  path: string;
  size: number;
}

export interface LibrarySource {
  readonly id: string;
  /** The files for a device: its built `.dkm` (and `.dks`, `.dkport`) files and every `.dkmod` (a package is not built for one device). */
  scan(device: string): Promise<SourceFile[]>;
  /**
   * A source of module folders (the repository, in the developer edition): every module of it from its manifest alone, with no packing or compiling. Its
   * modules are listed from these and compiled on install from `package`; its `scan` then lists the services and port files only.
   */
  manifests?(): Promise<ModuleManifest[]>;
  /** The module folder `id` of `manifests` as the bytes of a `.dkmod` (packed in memory, without `build/`). */
  package?(id: string): Promise<Uint8Array>;
  /** The bytes of one file of `scan`. */
  read(device: string, path: string): Promise<Uint8Array>;
  /** Keeps a file the user imports and gives its path; absent when the source takes no imports. */
  keep?(name: string, bytes: Uint8Array): Promise<string>;
  /** Removes a file that `keep` stored; absent when the source's files are not the user's to remove. */
  remove?(path: string): Promise<void>;
}
