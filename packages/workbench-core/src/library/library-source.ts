// Where library files come from: a folder of built modules, the files a site ships, the files a user added. Each app gives the library its own sources
// (the existing `TransferLibrary` of the desktop and of the site, wrapped by `transferLibrarySource`).

/** A file of a source: its path in the source and its size. */
export interface SourceFile {
  path: string;
  size: number;
}

export interface LibrarySource {
  readonly id: string;
  /** The files for a device: its built `.dkm` (and `.dks`, `.dkport`) files and every `.dkmod` (a package is not built for one device). */
  scan(device: string): Promise<SourceFile[]>;
  /** The module ids the source holds, read without building or compiling anything; absent when only `scan` and `read` can tell (they are cheap there). */
  knownIds?(): Promise<string[]>;
  /** The bytes of one file of `scan`. */
  read(device: string, path: string): Promise<Uint8Array>;
  /** Keeps a file the user imports and gives its path; absent when the source takes no imports. */
  keep?(name: string, bytes: Uint8Array): Promise<string>;
  /** Removes a file that `keep` stored; absent when the source's files are not the user's to remove. */
  remove?(path: string): Promise<void>;
}
