// The primary-device policy of the merge gate (docs/TESTING.md "Primary device"): a device test file the ownership step selects runs
// only the halves of the primary device (`primaryDevice` in config/gate.json). Other halves still run when
//   (a) the test does not list the primary device (a test of one other device): its own halves stay;
//   (b) the change touches a device-specific input of another device (its generated port file, a ports/fw entry with `devices`
//       naming it): that device's halves of the selected tests join (`extra`; a device file's own rule is in test-subset.mjs);
//   (c) the record sets `everyDevice: true` (it asserts behaviour that differs between devices);
//   (d) rotation: the other halves of one rotating slice of the selected files also run (`rotation` in config/gate.json, N slices;
//       the file's slice is sha1(project/file) mod N, the run's slice is the merge base sha mod N), so a regression that shows only on
//       a non-primary device meets a gate within N merges. `rotation` 0 or 1 adds nothing (1 would be every half: use --all-devices).
//   --all-devices restores every half. The halves left out stay in the gate's "left to the full tier" line.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEVICES } from './device-owners.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** The primary device short id from config/gate.json. */
export const primaryDevice = (root = ROOT) =>
  JSON.parse(readFileSync(join(root, 'config/gate.json'), 'utf8')).primaryDevice;

/** The rotation size N from config/gate.json (0: off). */
export const rotationSize = (root = ROOT) =>
  JSON.parse(readFileSync(join(root, 'config/gate.json'), 'utf8')).rotation ?? 0;

const hex8 = (text) => parseInt(text.slice(0, 8), 16);

/** The slice (0..n-1) of a device test file, stable over runs. */
export const sliceOfFile = (t, n) => hex8(createHash('sha1').update(`${t.project}/${t.file}`).digest('hex')) % n;

/** The slice of a run: the merge base commit sha mod n. `DIGI_ROTATION_SEED` (a sha) replaces it, so a plan replay with synthetic
 * commits stays deterministic (tools/nx/test-plans.mjs sets it to the sample's merge commit). */
export const sliceOfBase = (mergeBase, n, env = process.env) => hex8(env.DIGI_ROTATION_SEED || mergeBase) % n;

/** The device of a leaf target (`test-device--<file>--<dev>`), or undefined. */
export const deviceOfLeaf = (target) => DEVICES.find((d) => target.endsWith(`--${d}`));

/** `tests`: [{ targets, everyDevice, ... }]. Returns the tests with the targets the policy keeps (a test never loses all its halves).
 * `extra`: devices whose halves stay (rule b). `allDevices`: keep everything. `rotation`: { n, slice } also keeps every listed half of the
 * files in that slice (rule d); the halves it adds are named in `rotated`. */
export const narrowToPrimary = (tests, { primary, extra = [], allDevices = false, rotation }) => {
  if (allDevices) return tests;
  const keep = new Set([primary, ...extra]);
  return tests.map((t) => {
    if (t.everyDevice || !t.targets.some((x) => deviceOfLeaf(x) === primary)) return t;
    const kept = t.targets.filter((x) => keep.has(deviceOfLeaf(x)));
    if (!(rotation?.n > 1) || sliceOfFile(t, rotation.n) !== rotation.slice) return { ...t, targets: kept };
    const rotated = t.targets.filter((x) => !kept.includes(x));
    return rotated.length ? { ...t, targets: t.targets, rotated } : { ...t, targets: kept };
  });
};
