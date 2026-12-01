// Prints one sha256 hex line over untracked firmware-derived files, for a `runtime` input of a cached target (Nx hashes only tracked files):
//   node tools/nx/firmware-hash.mjs [--stock] [--cells] [PATH ...]
//   --stock  every stock image that devices/*.toml names (`[[firmware]] filename`, under $DIGI_FIRMWARE_DIR, else firmware/)
//   --cells  the image of each acceptance cell and the analysis files that `tools.patchkit.port_resolve` opens for it under out/ (the cfdb database,
//            the firmware databases, the Ghidra manifest, the extracted sections): machine-local, so the key holds their bytes
//   --overrides  the environment overrides that change what a run executes or reads: the binary overrides (DIGI_PATCHKIT, DIGI_PATCHKIT_BIN
//            and the daemons, by name and bytes) and PATCHKIT_BIN (port_resolve.patchkit_bin), and a module root override (PATCHKIT_MODULES,
//            DIGI_PK_ROOT, DIGI_RUNTIME_MODULES) refuses cache reuse, as in device-inputs.mjs
//   PATH     a file from the repository root
// Narrower than `device-inputs.mjs` (ready snapshots, sample card, binary overrides). A missing file hashes as missing.
import { globSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'smol-toml';
import { sha256FileOrMissing, sha256Of } from './digest.mjs';
import { CELLS, firmwareDir, overrideInputs, syxPath } from './device-inputs.mjs';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const args = process.argv.slice(2);
const files = new Set(args.filter((arg) => !arg.startsWith('--')));
const inRoot = (p) => join(root, p);
if (args.includes('--stock')) {
  for (const file of globSync('devices/*.toml', { cwd: root })) {
    for (const fw of parse(readFileSync(inRoot(file), 'utf8')).firmware ?? []) {
      if (fw.filename) files.add(join(firmwareDir(), fw.filename).replace(`${root}/`, ''));
    }
  }
}
if (args.includes('--cells')) {
  for (const cell of CELLS) {
    const label = `${cell.dev}-${cell.ver}`;
    files.add(syxPath(cell).replace(`${root}/`, ''));
    for (const pattern of [
      `out/cfdb/${label}-emac*.sqlite`,
      `out/firmware/${label}/**/*.sqlite`,
      `out/ghidra/${label}-emac/manifest.json`,
      `out/sections/${label}/section_*.bin`,
    ])
      for (const file of globSync(pattern, { cwd: root })) files.add(file);
  }
}
const lines = [];
if (args.includes('--overrides')) {
  lines.push(...(await overrideInputs()));
  const bin = process.env.PATCHKIT_BIN;
  lines.push(`PATCHKIT_BIN ${JSON.stringify(bin)} ${bin ? await sha256FileOrMissing(resolve(root, bin)) : ''}`);
}
for (const file of [...files].sort())
  lines.push(`${file} ${await sha256FileOrMissing(file.startsWith('/') ? file : inRoot(file))}`);
console.log(sha256Of(`firmware-hash v3\n${lines.join('\n')}`));
