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
  /** Deletes every build of the package with this hash (its entry was removed). */
  forget(dkmodHash: string): Promise<void>;
}

const PREFIX = 'dkm-build/';
const INDEX = 'dkm-build-index/';
const dec = new TextDecoder();
const enc = new TextEncoder();

export function createBuildCache(blobs: BlobStore): BuildCache {
  // the keys of a package's builds are listed under its hash: the store cannot be enumerated
  const keysOf = async (hash: string): Promise<string[]> => {
    const raw = await blobs.get(INDEX + hash);
    return raw ? (JSON.parse(dec.decode(raw)) as string[]) : [];
  };
  return {
    get: async (parts) => blobs.get(PREFIX + (await buildKey(parts))),
    async put(parts, dkm) {
      const key = PREFIX + (await buildKey(parts));
      await blobs.put(key, dkm);
      const keys = await keysOf(parts.dkmodHash);
      if (!keys.includes(key)) await blobs.put(INDEX + parts.dkmodHash, enc.encode(JSON.stringify([...keys, key])));
    },
    async forget(dkmodHash) {
      for (const key of await keysOf(dkmodHash)) await blobs.delete(key);
      await blobs.delete(INDEX + dkmodHash);
    },
  };
}
