import type { LibraryModule } from '../modules/dktransfer.ts';
import type { Compatibility } from './compatibility.ts';
import type { DkmodInfo } from './dkmod-reader.ts';
import type { ModuleManifest } from './manifest.ts';

/** One module of the library: a built `.dkm` or an imported `.dkmod`, with what the target says about it. */
export interface LibraryEntry {
  /** A built `.dkm`, an imported `.dkmod` file or a module folder of a manifest source (the repository). The last two are compiled when installed. */
  readonly kind: 'built' | 'dkmod' | 'folder';
  /** The module id (`author/name`). */
  readonly id: string;
  readonly version: string;
  /** A built file: the store hash of the `.dkm` (`fileHashHex`). An imported package: the sha256 of the `.dkmod` file, the key of its builds. A folder: empty (the package is made at the compile). */
  readonly hash: string;
  /** The device ids the entry is for: the one of a built file's scan, the `ports` a package or folder lists (empty: any). */
  readonly devices: readonly string[];
  /** The id of the source that holds the file and its path there. */
  readonly source: string;
  readonly path: string;
  readonly compatibility: Compatibility;
  /** A built file: the `.dkm` the entry installs. A package or folder has none: `Library.compile` makes it for the device. */
  readonly module?: LibraryModule;
  /** A package or folder: what its manifest says (id, version, type, ports, needs). */
  readonly manifest?: ModuleManifest;
  /** An imported package: what its file says. */
  readonly dkmod?: DkmodInfo;
}
