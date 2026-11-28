// The `.dkm` build cache: a compiled package is kept by what it was built from, so a runtime or SDK update, or another toolchain, builds it again.
import type { BlobStore } from '../blob-store.ts';
import { sha256Hex } from '../runtime/local-inputs.ts';

/** What a build depends on. */
export interface BuildKeyParts {
  /** The sha256 of the `.dkmod` file. */
  dkmodHash: string;
  device: string;
  runtimeVersion: string;
  sdkVersion: string;
  toolchainId: string;
}

/** The key: the sha256 of `dkmodHash|device|runtimeVersion|sdkVersion|toolchainId`. */
export function buildKey(p: BuildKeyParts): Promise<string> {
  return sha256Hex(
    new TextEncoder().encode([p.dkmodHash, p.device, p.runtimeVersion, p.sdkVersion, p.toolchainId].join('|')),
  );
}

export interface BuildCache {
  get(parts: BuildKeyParts): Promise<Uint8Array | undefined>;
  put(parts: BuildKeyParts, dkm: Uint8Array): Promise<void>;
}

const PREFIX = 'dkm-build/';

export function createBuildCache(blobs: BlobStore): BuildCache {
  return {
    get: async (parts) => blobs.get(PREFIX + (await buildKey(parts))),
    put: async (parts, dkm) => blobs.put(PREFIX + (await buildKey(parts)), dkm),
  };
}
