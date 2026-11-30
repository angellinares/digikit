// Patch sets and static acceptance root sets used by the image producer and the E8 manifest.
import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'smol-toml';
import { CELLS } from './device-inputs.mjs';
import { moduleManifests, packDevices } from './module-manifests.mjs';

/**
 * The roots of a static set on one device: the set's roots the device has a port for (a module with no `ports` is for the DSP devices, as
 * `packDevices`), and `core/card-guard` after `core/runtime` where the device data turns the write guard on (patchkit refuses a runtime set without it; a set that
 * lists it already keeps its one entry). Only a device with no SHARC (`caps.sharc` false) drops a root silently; on a SHARC device a root whose ports omit it is an
 * error, as patchkit fails for it.
 */
export const rootsOn = (roots, dev, manifests, { guard = false, sharc = true } = {}) => {
  const kept = roots.filter((id) => !manifests.has(id) || packDevices(manifests.get(id).manifest).includes(dev));
  const dropped = roots.filter((id) => !kept.includes(id));
  if (sharc && dropped.length) throw new Error(`${dev} has no port for ${dropped.join(', ')}`);
  const withGuard =
    guard && kept.includes('core/runtime') && !kept.includes('core/card-guard')
      ? kept.flatMap((id) => (id === 'core/runtime' ? [id, 'core/card-guard'] : [id]))
      : kept;
  return withGuard;
};

export const imageJobs = (root) => {
  const tables = globSync('devices/*.toml', { cwd: root })
    .map((f) => parse(readFileSync(join(root, f), 'utf8')))
    .filter((t) => t.device?.short);
  const setsOf = new Map(tables.map((t) => [t.device.short, Object.keys(t.patch_sets ?? {}).sort()]));
  const guards = new Set(tables.filter((t) => t.card?.guard?.enabled).map((t) => t.device.short));
  const sharcs = new Set(tables.filter((t) => t.capabilities?.dsp === 'sharc').map((t) => t.device.short));
  const manifests = moduleManifests(root);
  // The static --modules sets are also read by tests/regression/runtime/runtime-plan.ts.
  const { sets } = JSON.parse(readFileSync(join(root, 'tests/regression/runtime/image-roots.json'), 'utf8'));
  return CELLS.flatMap((cell) => [
    ...(setsOf.get(cell.dev) ?? []).map((set) => ({ cell, label: set, select: ['--set', set] })),
    ...sets
      .filter((set) => !set.devices || set.devices.includes(cell.dev))
      .map((set) => {
        const roots = rootsOn(set.roots, cell.dev, manifests, {
          guard: guards.has(cell.dev),
          sharc: sharcs.has(cell.dev),
        });
        return {
          cell,
          label: `roots:${set.id}`,
          select: ['--modules', roots.join(',')],
          // written beside the image (device-images.mjs): the roots the device gets, which the test's plan check compares against
          roots,
          keep: join(root, 'dist/bytes/images', cell.dev, set.id),
        };
      }),
  ]);
};
