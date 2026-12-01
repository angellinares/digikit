import { closureOf, type ModuleManifest } from '../emulator/module-manifests.ts';
import type { Device } from '../index.ts';
import { BASE_PATCH_SET, type DevRequest } from './request.ts';

/** A named view of the device: what to load, the keys that open it and the frame to take. */
export interface Preset {
  request: Pick<DevRequest, 'target' | 'store' | 'trace'>;
  keys: string;
  /** The device the keys are written for; undefined: any device of the module kinds. */
  only?: Device;
}

/** DOWN presses from the top of SETTINGS to the row: the DIGIKIT row of the system package is the ninth, a content module's demo row follows it. */
const settingsKeys = (downs: number, shot: string) =>
  `tap:NO,tap:SETTINGS,wait:400,tap:DOWN*${downs},tap:YES,wait:600,shot:${shot}`;

/** The real DIGIKIT menu of the system package. */
export const MENU_PRESET: Preset = {
  request: { target: BASE_PATCH_SET, store: [], trace: false },
  keys: settingsKeys(8, 'digikit-menu'),
  only: 'dn2',
};

/** The SDK UI component demo: `test/ui-demo` has its own SETTINGS row. */
export const UI_DEMO_PRESET: Preset = {
  request: { target: BASE_PATCH_SET, store: ['test/ui-demo*'], trace: false },
  keys: settingsKeys(9, 'ui-demo'),
  only: 'dn2',
};

/** The module kinds the faceplate preview can show. */
const RUNTIME_KINDS = ['machine', 'fx', 'service'];

/** Stock machine rows to step through from the first one to the preview's row, per device (the stock rows differ). */
const MACHINE_ROWS: Record<string, number> = { dt2: 7, dn2: 5 };

/**
 * A module id from a full id or an unambiguous leaf alias (`pluck`). With `allowMissing`, a full id is taken as it is (to stop its daemon after its manifest is gone).
 */
export function resolveModuleId(
  name: string,
  manifests: ReadonlyMap<string, ModuleManifest>,
  allowMissing = false,
): string {
  if (allowMissing && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(name)) return name;
  if (manifests.has(name)) return name;
  const matches = [...manifests.keys()].filter((id) => id.split('/').pop() === name);
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) throw new Error(`ambiguous module ${JSON.stringify(name)}: ${matches.sort().join(', ')}`);
  throw new Error(`unknown module ${JSON.stringify(name)}`);
}

/**
 * The preview of one runtime module: it goes on the card of the `emulator` image and is selected at boot. A machine is opened on its source row (the first machine
 * follows the stock rows of the device), anything else in DIGIKIT, MODULES. Its dependencies must be in the base set.
 */
export function modulePreset(
  name: string,
  device: Device,
  patchSets: Readonly<Record<string, readonly string[]>>,
  manifests: ReadonlyMap<string, ModuleManifest>,
): { id: string; preset: Preset } {
  const id = resolveModuleId(name, manifests);
  const read = (m: string) => {
    const found = manifests.get(m);
    if (!found) throw new Error(`unknown module ${JSON.stringify(m)}`);
    return found;
  };
  const kind = read(id).type;
  if (!kind || !RUNTIME_KINDS.includes(kind))
    throw new Error(`${id}: dk:module needs a runtime machine, fx or service (got ${JSON.stringify(kind)})`);
  const available = new Set(closureOf(patchSets[BASE_PATCH_SET] ?? [], read));
  const missing = closureOf([id], read).filter((m) => m !== id && !available.has(m));
  if (missing.length)
    throw new Error(
      `${id}: dependencies absent from ${device} ${BASE_PATCH_SET} patch set: ${missing.sort().join(', ')}`,
    );
  const wait = { wait_ms: 80 };
  const keys =
    kind === 'machine'
      ? JSON.stringify([
          ...Array(4).fill({ tap: 'NO' }),
          { tap: ['TRK', 'TRIG 1'] },
          { tap: ['FUNC', 'SRC'] },
          ...Array.from({ length: 16 }, () => [{ tap: 'UP' }, wait]).flat(),
          ...Array.from({ length: MACHINE_ROWS[device] ?? 5 }, () => [{ tap: 'DOWN' }, wait]).flat(),
          { tap: 'YES' },
          { wait_ms: 300 },
          { tap: 'YES' },
          { wait_ms: 300 },
          { shot: 'module' },
        ])
      : 'tap:NO,tap:SETTINGS,wait:400,tap:DOWN*8,tap:YES,wait:600,tap:DOWN*3,tap:YES,wait:600,shot:module';
  return { id, preset: { request: { target: BASE_PATCH_SET, store: [`${id}*`], trace: false }, keys } };
}
