// Prints one sha256 hex line over the untracked inputs of the device tests: firmware images, ready dirs
// and the DT2 sample card, plus binary overrides (root overrides deliberately prevent reuse).
// Mirrors packages/test-support/src/firmware-inputs.ts (FIRMWARE table, DIGI_FIRMWARE_DIR, ready files,
// DIGI_PK_READY_<DEV>_<VER> override) and tests/regression/runtime/devices.ts (DT2 card dir
// out/runs/patchkit/samples); a change there must change this file.
// The cells come from `[acceptance]` of the device files (device-files.mjs `acceptanceCells`); a ready dir is optional (`ready_dir`).
import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256FileOrMissing, sha256Of } from './digest.mjs';
import { acceptanceCells } from './device-files.mjs';
import { walkFiles } from './tree.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

// The stock images: $DIGI_FIRMWARE_DIR (relative to the repository root), else firmware/. The same rule as
// tools/firmware/config.py FIRMWARE_DIR and the control daemon.
export const firmwareDir = (env = process.env) =>
  env.DIGI_FIRMWARE_DIR ? resolve(root, env.DIGI_FIRMWARE_DIR) : join(root, 'firmware');

/** The acceptance cells of the device files (device-files.mjs `acceptanceCells`): `{ dev, ver, syx, ready?, samples }`. */
export const CELLS = acceptanceCells(root);
/** The stock image of a cell. */
export const syxPath = (cell, env = process.env) => join(firmwareDir(env), cell.syx);
const READY_FILES = ['digi-audio-m5.snap', 'digi-audio-dn2-image.bin', 'digi-audio-m5.snap.dsp', 'SOURCE.json'];

const filesUnder = (dir) =>
  walkFiles(dir)
    .map((p) => relative(dir, p))
    .sort();

const isFile = (p) => {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
};

// These binaries bypass prerequisite outputs. Hash bytes as well as the spelling of the path:
// an override can be replaced in place, and stat/read streams follow binary symlinks.
export const overrideInputs = async (env = process.env) => {
  const lines = [];
  for (const key of [
    'DIGI_EMUD',
    'DIGI_EMUD_DT2',
    'DIGI_EMUD_DN2',
    'DIGI_PATCHKIT',
    'DIGI_PATCHKIT_BIN',
    'DIGI_PLUSDRIVE',
    'DIGI_STORAGE_FAULT_EMUD',
    'DIGI_LP0_EMUD',
    'DIGI_DSP_PEEK_EMUD',
    'DIGI_DDR_MONITOR_EMUD',
    'DIGI_PATCHED_STARTUP_EMUD',
    'DIGI_STEREO_PROOF_EMUD',
    'DIGI_CATALOG_EMUD',
    'DIGI_FILES_EMUD_DT2',
    'DIGI_FILES_EMUD_DN2',
  ]) {
    const value = env[key];
    lines.push(`${key} ${JSON.stringify(value)}`);
    if (value) {
      // Do not open FIFOs/devices, which could hang the Nx runtime input.
      lines.push(`${key}/bytes ${isFile(value) ? await sha256FileOrMissing(value) : 'missing-or-not-file'}`);
      if (isFile(value)) lines.push(`${key}/mode ${statSync(value).mode & 0o777}`);
    }
  }
  for (const key of ['PATCHKIT_MODULES', 'DIGI_PK_ROOT', 'DIGI_RUNTIME_MODULES']) {
    const value = env[key];
    lines.push(`${key} ${JSON.stringify(value)}`);
    // Arbitrary module roots can read sources/includes outside their tree. Variant roots also
    // supply mutable out/cache/dko and out/tools. DIGI_RUNTIME_MODULES supplies external artifacts.
    // There is no bounded, proven read closure:
    // keep overrides supported, but refuse cache reuse (including missing/symlinked roots).
    if (value || (key === 'DIGI_RUNTIME_MODULES' && value !== undefined)) lines.push(`${key}/uncached ${randomUUID()}`);
  }
  // Specialized acceptance fixtures include cards, patched images/plans and provenance JSON
  // referring to further ready files. Avoid reusing a result without their transitive read closure.
  for (const key of [
    'DIGI_CATALOG_CARD',
    'DIGI_FILES_CARD_DT2',
    'DIGI_FILES_PATCH_DT2',
    'DIGI_FILES_PATCH_DN2',
    'DIGI_FILES_PLAN_DT2',
    'DIGI_FILES_PLAN_DN2',
    'DIGI_LP0_BOOT_FIXTURE',
  ]) {
    lines.push(`${key} ${JSON.stringify(env[key])}`);
    if (env[key] !== undefined) lines.push(`${key}/uncached ${randomUUID()}`);
  }
  for (const key of ['DIGI_LP0_VOICES', 'DIGI_LP0_CLOSE', 'DIGI_LP0_AUDIO', 'DIGI_LP0_FULL_BANK']) {
    lines.push(`${key} ${JSON.stringify(env[key])}`);
  }
  return lines;
};

export const deviceInputs = async () => {
  const lines = [];
  for (const c of CELLS) {
    const label = `${c.dev}-${c.ver}`;
    lines.push(`${label}/syx ${await sha256FileOrMissing(syxPath(c))}`);
    // a cell without a snapshot (`ready` unset) boots cold: no ready files to hash
    if (c.ready) {
      const readyDir =
        process.env[`DIGI_PK_READY_${c.dev.toUpperCase()}_${c.ver.replace('.', '')}`] ?? join(root, c.ready);
      for (const f of READY_FILES) lines.push(`${label}/ready/${f} ${await sha256FileOrMissing(join(readyDir, f))}`);
    }
    if (c.samples) {
      const dir = join(root, 'out/runs/patchkit/samples');
      for (const rel of filesUnder(dir)) {
        if (isFile(join(dir, rel))) lines.push(`${c.dev}/samples/${rel} ${await sha256FileOrMissing(join(dir, rel))}`);
      }
    }
  }

  return sha256Of(`device-inputs v2\n${[...lines, ...(await overrideInputs())].join('\n')}`);
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) console.log(await deviceInputs());
