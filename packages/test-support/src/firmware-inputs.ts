import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  firmwareDir as stockFirmwareDir,
  stockSyx,
  stockImage as stockImageOf,
} from '@digi/workbench-core/node/stock-image.ts';
import { registry } from '@digi/devices/node';
import { parse as parseToml } from 'smol-toml';
import { resolveTiers } from './emulator-config.ts';

export type Device = 'dt2' | 'dn2' | 'st';

/** The ids of the devices in the shared device registry (`devices/*.toml`), for tests that need any device. */
export function deviceIds(): readonly Device[] {
  return registry().ids as readonly Device[];
}

// (device, version) -> base .syx and ready dir. The ready dirs are `[acceptance] ready_dir` of the device files,
// like FIRMWARE in tools/patchkit/pk_harness.py.
// Override the ready dir with DIGI_PK_READY_<DEV>_<VER> (version without the dot).
function readyDirs(): Map<string, string> {
  // `[acceptance] ready_dir` of each device file
  const dir = path.join(repoRoot(), 'devices');
  const readyDirs = new Map<string, string>();
  for (const name of fs.readdirSync(dir).filter((n) => n.endsWith('.toml'))) {
    const t = parseToml(fs.readFileSync(path.join(dir, name), 'utf8')) as {
      device?: { short?: string };
      acceptance?: { ready_dir?: string };
    };
    if (t.device?.short && t.acceptance?.ready_dir) readyDirs.set(t.device.short, t.acceptance.ready_dir);
  }
  return readyDirs;
}

/**
 * Whether the device has prebuilt images: the one rule, an acceptance cell (`[acceptance] firmware`). patchkit:device-images patches the
 * images of every such device ahead; any other builds its image at test time. A ready snapshot (`ready_dir`) is a separate, optional part
 * of the cell: a cell without one boots cold.
 */
export const hasPrebuiltImages = (device: Device): boolean => registry().get(device).acceptance !== undefined;

function firmwareTable(): Record<string, { syx: string; ready: string }> {
  const dirs = readyDirs();
  const ready = (device: Device) => dirs.get(device) ?? '';
  return {
    'dt2 1.17': { syx: stockSyx('dt2'), ready: ready('dt2') },
    'dn2 1.12': { syx: stockSyx('dn2'), ready: ready('dn2') },
    // a device with no `[acceptance]` has no ready snapshot: its sessions boot the stock image cold (`dsp: 'cold'`)
    'st 1.42': { syx: stockSyx('st'), ready: ready('st') },
  };
}

export interface ReadyInputs {
  syx: string;
  readyDir: string;
  cfSnapshot: string;
  dspImage: string;
  dspState: string;
}

export function repoRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (;;) {
    if (fs.existsSync(path.join(dir, 'pnpm-workspace.yaml'))) return dir;
    const up = path.dirname(dir);
    if (up === dir) throw new Error('repo root (pnpm-workspace.yaml) not found');
    dir = up;
  }
}

/** Whether a cold session can run the device's audio peer. */
export function hasPeerAudio(device: Device): boolean {
  return registry().get(device).capabilities.dsp === 'peer';
}

/** Whether the device has a SHARC DSP: `[capabilities] dsp` of its device file is "sharc" (the shared device registry). */
export function hasDsp(device: Device): boolean {
  return registry().get(device).capabilities.dsp === 'sharc';
}

/** Whether the module `id` is in the device's `emulator` patch set (`[patch_sets] emulator` of its device file), the image the emulator patches in itself. */
export function emulatorSetHas(device: Device, id: string): boolean {
  return registry().get(device).patchSets.emulator?.includes(id) ?? false;
}

/** Whether the module `id` is in the device's patch set `set` (`[patch_sets] <set>` of its device file): the predicate a record's `patch_sets.<set>` `contains` selector applies. */
export function patchSetHas(device: Device, set: string, id: string): boolean {
  return registry().get(device).patchSets[set]?.includes(id) ?? false;
}

/**
 * The daemon of a device without a DSP: the no-core build `dist/bin/digi-emud-nodsp` (`digi-control:daemon-nodsp`; such a device has
 * no entry in dist/daemons.json). Throws, naming the Nx target, when it is not built; a test never spawns the build.
 */
export function noDspDaemon(device: Device): string {
  const binary = path.join(repoRoot(), 'dist/bin/digi-emud-nodsp');
  if (!fs.existsSync(binary))
    throw new Error(`the ${device} daemon ${binary} is missing: run pnpm nx:pilot run digi-control:daemon-nodsp`);
  return binary;
}

/** `DIGI_SHARC_CORE_LIB_<DEV>`: the core library a daemon of this device loads (`verify_build daemons|cores` writes it to
 * dist/daemons.json beside `DIGI_EMUD_<DEV>`). The environment wins over the file, so a
 * variable set by hand (another library) overrides `dist/daemons.json`. A daemon has no static core: with neither, it
 * stops with a message that names the variable and `verify_build cores`. */
export function coreLibEnv(device: Device, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const key = `DIGI_SHARC_CORE_LIB_${device.toUpperCase()}`;
  if (env[key]) return {};
  const file = path.join(repoRoot(), 'dist/daemons.json');
  try {
    const value = (JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, string>)[key];
    return value ? { [key]: value } : {};
  } catch {
    return {};
  }
}

/** The stock images: $DIGI_FIRMWARE_DIR (relative to the repository root), else firmware/ (the rule of `@digi/workbench-core/node/stock-image.ts`, which `wb transfer` shares). */
export function firmwareDir(env: NodeJS.ProcessEnv = process.env): string {
  return stockFirmwareDir(repoRoot(), env);
}

/** The stock .syx of a device on its analysis version (the file `wb transfer install` binds services to). */
export function stockImage(device: Device, env: NodeJS.ProcessEnv = process.env): string {
  return stockImageOf(device, repoRoot(), env);
}

/** The .syx and ready-input files of a device and firmware version; throws when one is missing. */
export function resolveInputs(device: Device, firmware: string): ReadyInputs {
  const root = repoRoot();
  const spec = firmwareTable()[`${device} ${firmware}`];
  let syx: string;
  let readyDir: string;
  if (spec) {
    syx = path.join(firmwareDir(), spec.syx);
    const env = process.env[`DIGI_PK_READY_${device.toUpperCase()}_${firmware.replace('.', '')}`];
    readyDir = env ?? path.join(root, spec.ready);
  } else {
    throw new Error(`no firmware entry for ${device} ${firmware}`);
  }
  // no ready dir (a device without `[acceptance]`): the stock image alone, for a cold boot
  if (!spec.ready) {
    if (!fs.existsSync(syx)) throw new Error(`${syx} is missing`);
    return { syx, readyDir: '', cfSnapshot: '', dspImage: '', dspState: '' };
  }
  const ready = {
    syx,
    readyDir,
    cfSnapshot: path.join(readyDir, 'digi-audio-m5.snap'),
    dspImage: path.join(readyDir, 'digi-audio-dn2-image.bin'),
    dspState: path.join(readyDir, 'digi-audio-m5.snap.dsp'),
  };
  for (const f of [ready.syx, ready.cfSnapshot, ready.dspImage, ready.dspState]) {
    if (!fs.existsSync(f)) {
      throw new Error(
        `${f} is missing; build the ready dir with ` +
          `\`uv run python -m tools.emulator.ready ${device} --syx ${syx} --out ${readyDir} --force\``,
      );
    }
  }
  return ready;
}

/** Exact offline artifact identity; modules are the prepared plan's complete dependency closure. */
export interface PreparedRuntimeImage {
  syx: string;
  baseSha256: string;
  syxSha256: string;
  modules: string[];
}

export function validatePreparedRuntimeImage(image: PreparedRuntimeImage, stockSyx: string): void {
  const digest = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  if (
    !/^[a-f0-9]{64}$/.test(image.baseSha256) ||
    !/^[a-f0-9]{64}$/.test(image.syxSha256) ||
    digest(stockSyx) !== image.baseSha256 ||
    digest(image.syx) !== image.syxSha256 ||
    image.modules.length === 0 ||
    new Set(image.modules).size !== image.modules.length
  ) {
    throw new Error('prepared runtime image does not match its stock/artifact hashes or module membership');
  }
}

/** Runtime boots require ready inputs from this stock image, without forced interrupt state. */
export function validateRuntimeInputs(inputs: ReadyInputs): void {
  if (!inputs.readyDir) return; // a cold boot has no ready provenance
  const source = JSON.parse(fs.readFileSync(path.join(inputs.readyDir, 'SOURCE.json'), 'utf8'));
  const sha256 = createHash('sha256').update(fs.readFileSync(inputs.syx)).digest('hex');
  if (source.syx_sha256 !== sha256 || source.intc_force !== false) {
    throw new Error(`${inputs.readyDir}: runtime ready provenance mismatch (stock SHA-256 or intc_force)`);
  }
}

/** Match the coupled launcher's verified fast-tier defaults for the actual stock bytes (rules: emulator-config.ts).
 * DEVICE is the device of the firmware: its core reads the lists with its suffix (DT2 `_2`, DN2 none).
 * Explicit values (including empty strings) win; DIGI_EMU_FAST=0 suppresses defaults.
 * The daemon inherits process.env, so disabled defaults do not erase explicit settings. */
export function coupledEnv(
  syx: string,
  device: Device,
  environ: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  if (environ.DIGI_EMU_FAST === '0') return {};
  const digest = createHash('sha256').update(fs.readFileSync(syx)).digest('hex');
  const config = JSON.parse(fs.readFileSync(path.join(repoRoot(), 'config/emulator.json'), 'utf8'));
  // A core library reads the region lists of its device: the DT2 core `_2` names (`GenCore::env_suffix`).
  const res = resolveTiers({ context: 'tests', digest, environ, config, slot: device === 'dt2' ? '_2' : '' });
  return { ...res.explicit, ...res.add };
}
