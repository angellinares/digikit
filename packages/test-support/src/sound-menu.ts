import type { Device } from './firmware-inputs.ts';
import { deviceFile, num } from './boot-window.ts';

/**
 * The SOUND menu's INIT TRACK SOUND flow as a device file gives it: `[ui.sound_menu]`. Keys are names of the device's key table. The menu opens with `openKey` tapped while
 * `openHeld` is down, on the selected track; its cursor starts on the first row; `initRow` DOWN presses reach INIT TRACK SOUND; `confirmKey` opens the confirm window and
 * confirms it. `resetIndices` are the sound parameters (indices of the sound object) that an init sets to their defaults and that a test can read back, with the default of each.
 */
export interface SoundMenuFacts {
  openKey: string;
  openHeld?: string;
  nextKey: string;
  confirmKey: string;
  cancelKey: string;
  initRow: number;
  resetIndices: { index: number; value: number }[];
}

const name = (table: Record<string, unknown>, key: string, where: string): string => {
  const v = table[key];
  if (typeof v !== 'string' || v === '') throw new Error(`${where}: ${key} must be a key name`);
  return v;
};

/** The facts from a parsed device file; undefined when it has no `[ui.sound_menu]` table. */
export function soundMenuFactsOf(
  file: { ui?: Record<string, unknown> },
  where = 'device file',
): SoundMenuFacts | undefined {
  const t = file.ui?.sound_menu as Record<string, unknown> | undefined;
  if (!t) return undefined;
  const w = `${where} [ui.sound_menu]`;
  const indices = t.reset_indices;
  const values = t.reset_values;
  if (!Array.isArray(indices) || !Array.isArray(values) || indices.length === 0 || indices.length !== values.length)
    throw new Error(`${w}: reset_indices and reset_values must be lists of the same length`);
  return {
    openKey: name(t, 'open_key', w),
    openHeld: t.open_held === undefined ? undefined : name(t, 'open_held', w),
    nextKey: name(t, 'next_key', w),
    confirmKey: name(t, 'confirm_key', w),
    cancelKey: name(t, 'cancel_key', w),
    initRow: num(t, 'init_row', w),
    resetIndices: indices.map((index, i) => ({ index: Number(index), value: Number(values[i]) })),
  };
}

const cache = new Map<Device, SoundMenuFacts | undefined>();

/** The sound menu facts of `device`; undefined: its device file does not give them. */
export function soundMenuFacts(device: Device): SoundMenuFacts | undefined {
  if (!cache.has(device)) {
    const { name: file, file: parsed } = deviceFile(device);
    cache.set(device, soundMenuFactsOf(parsed, file));
  }
  return cache.get(device);
}
