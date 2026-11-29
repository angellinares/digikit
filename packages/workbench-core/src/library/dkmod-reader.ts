// Reading a `.dkmod` (the module source package, packages/patchkit/src/dkmod/). The zip and the checks (every sha256, unsafe paths, refused author and
// type) are Rust: `patchkit.wasm`'s `pk_dkmod_read` (DkNeeds.dkmod). There is no zip code in TypeScript; the library takes a reader as an argument.

import type { ModuleManifest } from './manifest.ts';

/** What a library shows of a checked `.dkmod`. */
export interface DkmodInfo {
  id: string;
  version: string;
  author: string;
  type: string;
  /** The sha256 of the prebuilt page bundle `page/index.js`, when the package carries one. */
  page_sha256: string | null;
  files: { path: string; sha256: string; size: number }[];
  /** patchkit's summary of the manifest (`ManifestSummary`); null when the manifest does not give one (the package is listed with no devices or needs). */
  manifest: ModuleManifest | null;
  /** The text of the package's `module.toml`. */
  module_toml: string;
}

export interface DkmodReader {
  /** Opens the package and checks it; throws with the reason (a readable message) when the file is not a valid `.dkmod`. */
  read(bytes: Uint8Array): DkmodInfo;
}
