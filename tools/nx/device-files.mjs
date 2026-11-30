// The files of each device: its device file, its `<stem>-*` companions (LED map, peer file) and its ports. A device with no acceptance cell
// (no `[acceptance]` table) runs no device test and has no prebuilt images: the one rule, `acceptanceCells` below. Device-test keys leave out the files of every other device
// (device-test-keys.mjs, patchkit-key.mjs): an edit of them cannot change a run on this device.
import { globSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'smol-toml';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

const devices = (workspaceRoot) =>
  globSync('devices/*.toml', { cwd: workspaceRoot })
    .sort()
    .flatMap((file) => {
      const t = parse(readFileSync(join(workspaceRoot, file), 'utf8'));
      if (!t.device?.short) return [];
      return [
        {
          short: t.device.short,
          stem: basename(file, '.toml'),
          cell: Boolean(t.acceptance?.firmware),
          dsp: t.capabilities?.dsp === 'sharc',
          data: t,
        },
      ];
    });
const globsOf = ({ stem, short }) => [`devices/${stem}.toml`, `devices/**/${stem}-*.toml`, `ports/${short}-*.toml`];

/** The short ids of the device files. */
export const deviceShorts = (workspaceRoot = root) => devices(workspaceRoot).map((d) => d.short);
/**
 * The acceptance cells, one per device with `[acceptance] firmware` (the one definition of "has prebuilt images"): `{ dev, ver, syx, ready, samples }`.
 * `syx` is the filename of the `[[firmware]]` of that version; `ready` is `[acceptance] ready_dir` (repo-relative) or undefined when the device has
 * no snapshot and boots cold; `samples` is `[acceptance] sample_card`.
 */
export const acceptanceCells = (workspaceRoot = root) =>
  devices(workspaceRoot)
    .filter((d) => d.cell)
    .map(({ short, data }) => {
      const ver = data.acceptance.firmware;
      const syx = data.firmware?.find((f) => f.version === ver)?.filename;
      if (!syx)
        throw new Error(`devices/${short}: [acceptance] firmware ${ver} is not a [[firmware]] version with a filename`);
      return { dev: short, ver, syx, ready: data.acceptance.ready_dir, samples: Boolean(data.acceptance.sample_card) };
    });
/** The short ids of the devices with an acceptance cell: the ones a device test runs on. */
export const cellShorts = (workspaceRoot = root) =>
  devices(workspaceRoot)
    .filter((d) => d.cell)
    .map((d) => d.short);
/** The short ids of the devices without a SHARC DSP (`[capabilities] dsp = "none"`): their daemon is the build without a core. */
export const noDspShorts = (workspaceRoot = root) =>
  devices(workspaceRoot)
    .filter((d) => !d.dsp)
    .map((d) => d.short);
const valueAt = (data, path) => path.split('.').reduce((v, k) => v?.[k], data);
/**
 * The short ids of the devices whose device-data value at the dotted `path` (`memory.runtime_buffers`) matches: `is` (a string equal to the value) or
 * `contains` (a string that is an element of the list value, as `patch_sets.emulator` holds `core/health`). Exactly one of the two, a string; `path` must be a
 * string and exist in at least one device file, and at least one device must match: an error names the selector and `owner` (the record's file).
 */
export const deviceShortsWhere = (selector, workspaceRoot = root, owner = 'a runtimeAcceptance record') => {
  const { where: path, is, contains } = selector;
  const text = JSON.stringify(selector);
  if (typeof path !== 'string') throw new Error(`${owner}: selector ${text} needs a string \`where\``);
  if (is === undefined && contains === undefined)
    throw new Error(`${owner}: selector ${text} needs a string \`is\` or \`contains\``);
  if (is !== undefined && contains !== undefined)
    throw new Error(`${owner}: selector ${text} names both \`is\` and \`contains\`: use one`);
  const form = is !== undefined ? 'is' : 'contains';
  if (typeof (is ?? contains) !== 'string') throw new Error(`${owner}: selector ${text} needs a string \`${form}\``);
  const all = devices(workspaceRoot);
  if (!all.some((d) => valueAt(d.data, path) !== undefined))
    throw new Error(`${owner}: selector ${text} names a path that no devices/*.toml has`);
  const matches = (value) => (is !== undefined ? value === is : Array.isArray(value) && value.includes(contains));
  const hit = all.filter((d) => matches(valueAt(d.data, path))).map((d) => d.short);
  if (!hit.length) throw new Error(`${owner}: selector ${text} matches no device`);
  return hit;
};
/** Repository-relative globs of the files of the device `short`. */
export const filesOf = (short, workspaceRoot = root) => {
  const own = devices(workspaceRoot).find((d) => d.short === short);
  if (!own) throw new Error(`no device file with short = "${short}"`);
  return globsOf(own);
};
/** Globs of the files of every device except `short`. */
export const otherFiles = (short, workspaceRoot = root) =>
  devices(workspaceRoot)
    .filter((d) => d.short !== short)
    .flatMap(globsOf);
/** Globs of the files of the devices without a cell: no device test runs on them. */
export const nonCellGlobs = (workspaceRoot = root) =>
  devices(workspaceRoot)
    .filter((d) => !d.cell)
    .flatMap(globsOf);
