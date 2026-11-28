import type { LibraryModule } from '../modules/dktransfer.ts';
import type { Compatibility } from './compatibility.ts';
import type { DkmodInfo } from './dkmod-reader.ts';

/** One module of the library: a built `.dkm` or an imported `.dkmod`, with what the target says about it. */
export interface LibraryEntry {
  readonly kind: 'built' | 'dkmod';
  /** The module id (`author/name`). */
  readonly id: string;
  readonly version: string;
  /** A built file: the store hash of the `.dkm` (`fileHashHex`). A package: the sha256 of the `.dkmod` file, the key of its builds. */
  readonly hash: string;
  /** The device ids the entry is for: the one of a built file's scan, the `ports` a package lists (empty: any). */
  readonly devices: readonly string[];
  /** The id of the source that holds the file and its path there. */
  readonly source: string;
  readonly path: string;
  readonly compatibility: Compatibility;
  /** The `.dkm` the entry installs: the built file, or the package's build for the target's device (absent when it did not compile or was not tried). */
  readonly module?: LibraryModule;
  /** A package: what its manifest says. */
  readonly dkmod?: DkmodInfo;
}
