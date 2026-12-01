import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { coreLibEnv, repoRoot, type Device } from '../index.ts';
import type { EmulatorDsp } from '../emulator/dsp-mode.ts';
import type { ModuleManifest } from '../emulator/module-manifests.ts';

/** What one `dk:dev` call asks for on one device. */
export interface DevRequest {
  device: Device;
  /** A patch set of the device file (`emulator`), or module ids separated by commas. */
  target: string;
  /** `--store` entries: `ID`, `ID*` (also selected at boot), `synth:NAME:BSS`, `file:SRC=DEST`. */
  store: string[];
  /** Build the card modules with `DK_TRACE`. */
  trace: boolean;
}

/** The entries of a `--store` text: ids separated by commas. */
export const parseStore = (text: string | undefined): string[] => (text ?? '').split(',').filter(Boolean);

/** Where the kept daemons and their cards live: one directory per request below this. */
export const devRunsRoot = (): string => path.join(repoRoot(), 'out/runs/patchkit');

/** Where `shot:NAME` writes `NAME.png`: `<out>/<device>/`. */
export const defaultShotRoot = (): string => path.join(repoRoot(), 'out/runs/devreload');

/** The request as a directory-name slug: the target, the store and the trace flag (the name the Python tool gave, so a kept daemon of either is found). */
export function slugOf(request: Pick<DevRequest, 'target' | 'store' | 'trace'>): string {
  const text =
    request.target +
    (request.store.length ? `+store-${request.store.join(',')}` : '') +
    (request.trace ? '+trace' : '');
  return text.replace(/[^A-Za-z0-9.+-]+/g, '_');
}

/**
 * The run directory of a request: `run-devreload-<device>-<slug>-<dsp>-b<key>`. The directory holds the kept daemon, which is reused only by the same daemon
 * binary and core library (the key): another build gets its own directory, and a daemon of an older build stays where it is and is never reloaded.
 */
export function runDirName(request: DevRequest, dsp: EmulatorDsp, key: string): string {
  return `run-devreload-${request.device}-${slugOf(request)}-${dsp}${key ? `-b${key}` : ''}`;
}

/** Whether the directory name `name` held a kept daemon of this request, whatever its mode and binary key (also the older names without a mode or a key). */
export function isKeptNameOf(name: string, request: DevRequest): boolean {
  const base = `run-devreload-${request.device}-${slugOf(request)}`;
  return [base, `${base}-zero`, `${base}-sharc`].some((b) => name === b || name.startsWith(`${b}-b`));
}

/** Every run directory of this checkout that holds (or held) a daemon of the request, whatever its binary key and mode. Nothing outside `root` is looked at. */
export function keptRunDirs(request: DevRequest, root: string = devRunsRoot()): string[] {
  if (!fs.existsSync(root)) return [];
  return fs
    .readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory() && isKeptNameOf(e.name, request))
    .map((e) => path.join(root, e.name))
    .sort();
}

const fileIdentity = (file: string | undefined): string => {
  if (!file) return '';
  try {
    const stat = fs.statSync(file);
    return `${fs.realpathSync(file)}:${stat.size}:${stat.mtimeMs}`;
  } catch {
    return '';
  }
};

/**
 * A short key of the daemon binary and the SHARC core library a run would use ('' when the binary does not exist yet). It reads file metadata only and never builds.
 * `core` is the library named by `DIGI_SHARC_CORE_LIB_<DEV>` or written to dist/daemons.json.
 */
export function daemonIdentity(binary: string | undefined, core?: string): string {
  const first = fileIdentity(binary);
  if (!first) return '';
  return createHash('sha256')
    .update(`${first}|${fileIdentity(core)}`)
    .digest('hex')
    .slice(0, 8);
}

/** The core library of a device as the daemon would load it (`coreLibEnv`: the environment, else dist/daemons.json). */
export function coreLibrary(device: Device, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const key = `DIGI_SHARC_CORE_LIB_${device.toUpperCase()}`;
  return env[key] || coreLibEnv(device, env)[key];
}

/** What the request resolves to: the base patch set of the image and the modules that go on the card. */
export interface ResolvedTarget {
  patchSet: { name: string; roots: string[] };
  /** Content modules named by the target: they are packed onto the card and selected at boot. */
  cardModules: string[];
}

/** The base set of a target that names modules. */
export const BASE_PATCH_SET = 'emulator';

/**
 * A target is a patch set of the device file, or module ids. A core module id (a part of the runtime: `core/ui`) must be in the base set and says
 * "this runtime"; any other id is a content module that goes on the card and is selected at boot, as a `--store ID*` entry would.
 */
export function resolveTarget(
  target: string,
  patchSets: Readonly<Record<string, readonly string[]>>,
  read: (id: string) => ModuleManifest,
  closure: (roots: readonly string[]) => string[],
): ResolvedTarget {
  const named = patchSets[target];
  if (named) return { patchSet: { name: target, roots: [...named] }, cardModules: [] };
  const base = patchSets[BASE_PATCH_SET];
  if (!base) throw new Error(`no patch set ${BASE_PATCH_SET} for this device`);
  const ids = target.split(',').filter(Boolean);
  if (ids.length === 0) throw new Error('dk:dev needs a patch set or module ids');
  const inBase = new Set(closure(base));
  const cardModules: string[] = [];
  for (const id of ids) {
    const m = read(id);
    if (m.category === 'core') {
      if (!inBase.has(id))
        throw new Error(
          `${id} is a core module that the ${BASE_PATCH_SET} patch set does not contain: name a patch set that has it`,
        );
    } else cardModules.push(id);
  }
  return { patchSet: { name: BASE_PATCH_SET, roots: [...base] }, cardModules };
}
