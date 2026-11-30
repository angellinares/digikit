// Patch sets and static acceptance root sets used by the image producer and the E8 manifest.
import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'smol-toml';
import { CELLS } from './device-inputs.mjs';
import { moduleManifests, packDevices } from './module-manifests.mjs';

/**
 * The roots of a static set on one device: the set's roots the device has a port for (a module with no `ports` is for the DSP devices, as
 * `packDevices`), and `core/card-guard` after `core/runtime` where the device data turns the write guard on (patchkit refuses a runtime set without it).
 */
export const rootsOn = (roots, dev, manifests, guard) => {
  const kept = roots.filter((id) => !manifests.has(id) || packDevices(manifests.get(id).manifest).includes(dev));
  return guard && kept.includes('core/runtime')
    ? kept.flatMap((id) => (id === 'core/runtime' ? [id, 'core/card-guard'] : [id]))
    : kept;
};

export const imageJobs = (root) => {
  const tables = globSync('devices/*.toml', { cwd: root })
    .map((f) => parse(readFileSync(join(root, f), 'utf8')))
    .filter((t) => t.device?.short);
  const setsOf = new Map(tables.map((t) => [t.device.short, Object.keys(t.patch_sets ?? {}).sort()]));
  const guards = new Set(tables.filter((t) => t.card?.guard?.enabled).map((t) => t.device.short));
  const manifests = moduleManifests(root);
  // The static --modules sets are also read by tests/regression/runtime/runtime-plan.ts.
  const { sets } = JSON.parse(readFileSync(join(root, 'tests/regression/runtime/image-roots.json'), 'utf8'));
  return CELLS.flatMap((cell) => [
    ...(setsOf.get(cell.dev) ?? []).map((set) => ({ cell, label: set, select: ['--set', set] })),
    ...sets
      .filter((set) => !set.devices || set.devices.includes(cell.dev))
      .map((set) => ({
        cell,
        label: `roots:${set.id}`,
        select: ['--modules', rootsOn(set.roots, cell.dev, manifests, guards.has(cell.dev)).join(',')],
        keep: join(root, 'dist/bytes/images', cell.dev, set.id),
      })),
  ]);
};
