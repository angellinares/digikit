import type { Device } from '@digi/test-support';
import { hasPrebuiltImages } from '../devices.ts';
import { patchkit } from '../patchkit.ts';
import type { PatchExec } from '../runtime-plan.ts';
import type { RigImageRequest } from './rig-options.ts';

/** Where a rig's image comes from, with the device rule applied. */
export interface ResolvedImage {
  source: 'listed' | 'patchExec' | 'daemon';
  /** `listed`: the roots of image-roots.json (undefined: the emulator patch set, copied from the image made ahead). */
  roots?: string[];
  /** `patchExec`: the runner that builds the image. */
  exec?: PatchExec;
  /** `daemon`: the patch set the daemon applies. */
  patchSet?: string;
  /** Plan symbols to resolve besides the runtime's own. */
  symbols: string[];
  /** The image holds the runtime (`DKRT_BOOT`, its readiness and write watch); false for a patched-in module only. */
  hasRuntime: boolean;
}

/** The device facts the rule reads. */
export interface ImageFacts {
  hasPrebuiltImages(device: Device): boolean;
}

export const IMAGE_FACTS: ImageFacts = { hasPrebuiltImages };

/** The default runner of a device without prebuilt images: the patchkit helper that marks the test live. */
export const defaultPatchExec: PatchExec = (args, opts) => patchkit(args, opts);

const RUNTIME_SYMBOLS = ['DKRT_BOOT', 'DKRT_HOST_DIR'];

/**
 * The device-data rule: a device without prebuilt images builds its own image at test time (roots are ignored, the default patchkit runner is
 * used unless the request names one); any other takes the requested source. Pure.
 */
export function resolveImage(
  device: Device,
  requested: RigImageRequest = { kind: 'listed' },
  facts: ImageFacts = IMAGE_FACTS,
): ResolvedImage {
  const hasRuntime = requested.kind !== 'plain';
  const own = requested.kind === 'daemon' ? [] : (requested.symbols ?? []);
  const symbols = [...(hasRuntime && requested.kind !== 'daemon' ? RUNTIME_SYMBOLS : []), ...own];
  if (!facts.hasPrebuiltImages(device))
    return {
      source: 'patchExec',
      exec: requested.kind === 'patchExec' ? (requested.exec ?? defaultPatchExec) : defaultPatchExec,
      symbols,
      hasRuntime,
    };
  switch (requested.kind) {
    case 'daemon':
      return { source: 'daemon', patchSet: requested.patchSet, symbols, hasRuntime };
    case 'patchExec':
      return { source: 'patchExec', exec: requested.exec ?? defaultPatchExec, symbols, hasRuntime };
    case 'listed':
      return { source: 'listed', roots: requested.roots, symbols, hasRuntime };
    case 'plain':
      return { source: 'listed', symbols, hasRuntime };
  }
}
