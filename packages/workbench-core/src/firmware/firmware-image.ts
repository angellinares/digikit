import type { FirmwareInfo } from '../runtime/runtime';

export const hasFirmwareRuntime = (info: FirmwareInfo): boolean =>
  info.runtime !== null && info.runtime.has_runtime !== false;

/** The active image is independent of the preferences for the next Open or Reload. */
export function firmwarePatchSetLabel(info: FirmwareInfo): string {
  if (info.flashedRecipe) return `${info.flashedRecipe} (flashed)`;
  if (!info.runtime) return 'Stock';
  if (info.runtime.patched && info.runtime.set)
    return `${info.runtime.set}${info.runtime.cache_hit ? ' (cached)' : ''}`;
  return 'Prepatched · patch set unknown';
}
