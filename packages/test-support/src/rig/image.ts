import type { Device } from '../index.ts';
import { rigPlan, type RigPlan } from '../emulator/devices.ts';
import type { PatchExec } from './runtime-plan.ts';
import type { RigImageRequest } from './rig-options.ts';

/** Where a rig's image comes from, with the device rule applied. */
export interface ResolvedImage {
  source: 'listed' | 'patchExec' | 'daemon';
  /** `listed`: the roots of image-roots.json (undefined: the emulator patch set, copied from the image made ahead). */
  roots?: string[];
  /** `patchExec`: the runner that builds the image. */
  exec?: PatchExec;
  /** `daemon`: the patch set the daemon applies; `listed` without roots: the patch set of the image made ahead (default `emulator`). */
  patchSet?: string;
  /** Plan symbols to resolve besides the runtime's own. */
  symbols: string[];
  /** The image holds the runtime (`DKRT_BOOT`, its readiness and write watch); false for a patched-in module only. */
  hasRuntime: boolean;
}

const RUNTIME_SYMBOLS = ['DKRT_BOOT'];

/**
 * The image source and patch set come from `rigPlan` (the one rule of image, DSP and patch set; pass `plan` to inject it): a `daemon` image is the daemon's own patching on any device; a device whose plan builds its image
 * (`patchExec`) takes the caller's runner (roots are ignored; a default here would import patchkit.ts, and the test-key scan follows even a literal dynamic import); any other takes the requested source. Pure.
 */
export function resolveImage(
  device: Device,
  requested: RigImageRequest = { kind: 'listed' },
  plan: RigPlan = rigPlan(device, { patchSet: 'patchSet' in requested ? requested.patchSet : undefined }),
): ResolvedImage {
  const hasRuntime = requested.kind !== 'plain';
  const own = requested.kind === 'daemon' ? [] : (requested.symbols ?? []);
  const symbols = [...new Set([...(hasRuntime && requested.kind !== 'daemon' ? RUNTIME_SYMBOLS : []), ...own])];
  // the daemon patches stock itself: there is no image to build or copy, whatever the device
  if (requested.kind === 'daemon') return { source: 'daemon', patchSet: plan.patchSet, symbols, hasRuntime };
  if (plan.image === 'patchExec' || requested.kind === 'patchExec')
    return {
      source: 'patchExec',
      exec:
        requested.kind === 'listed' || requested.kind === 'patchExec' || requested.kind === 'plain'
          ? requested.exec
          : undefined,
      symbols,
      hasRuntime,
    };
  return requested.kind === 'listed'
    ? { source: 'listed', roots: requested.roots, patchSet: plan.patchSet, symbols, hasRuntime }
    : { source: 'listed', roots: requested.roots, symbols, hasRuntime };
}
