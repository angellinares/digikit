#!/usr/bin/env node
// The repository's side of the browser module build, as one bundle (packages/workbench-core/src/library/wasm/file-bundle.ts): the include folders of a
// ColdFire module build, `sdk/src` and `sdk/dsp` below their repository paths, gcc's headers as `/gcc-include/*` and the ColdFire libgcc as `/libgcc-cf54418.a` (the last
// two from dist/gcc-wasm, the output of `patchkit:gcc-wasm-fetch`). A module builds against the SDK of the machine that receives it, so an app ships this
// bundle with its own SDK. Output: dist/gcc-wasm-inputs/inputs.bin (the Nx target `patchkit:gcc-wasm-inputs`).
//   node tools/patchkit/gcc_wasm_inputs.mjs [--out FILE] [--toolchain DIR]
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { writeFileBundle } from '../../packages/workbench-core/src/library/wasm/file-bundle.ts';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const { values } = parseArgs({
  options: {
    out: { type: 'string', default: path.join(ROOT, 'dist/gcc-wasm-inputs/inputs.bin') },
    toolchain: { type: 'string', default: path.join(ROOT, 'dist/gcc-wasm') },
  },
});
// tools/patchkit/toolchain/pins.toml [include] cf, then what the SDK build adds
const FOLDERS = [
  'ports/bindings/inc',
  'ports/bindings/include',
  'runtime/core/include',
  'runtime/platform/ui/include',
  'sdk/include',
  'sdk/src',
  'sdk/dsp',
];

function walk(dir, out = []) {
  for (const name of fs.readdirSync(dir).sort()) {
    const p = path.join(dir, name);
    if (fs.statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

const files = [];
for (const folder of FOLDERS)
  for (const f of walk(path.join(ROOT, folder))) files.push([path.relative(ROOT, f), fs.readFileSync(f)]);
const include = path.join(values.toolchain, 'include');
if (!fs.existsSync(include)) {
  process.stderr.write(`gcc-wasm-inputs: no ${path.relative(ROOT, include)}: run patchkit:gcc-wasm-fetch first\n`);
  process.exit(1);
}
for (const name of fs.readdirSync(include).sort())
  files.push([`/gcc-include/${name}`, fs.readFileSync(path.join(include, name))]);
files.push(['/libgcc-cf54418.a', fs.readFileSync(path.join(values.toolchain, 'libgcc-cf54418.a'))]);
fs.mkdirSync(path.dirname(values.out), { recursive: true });
fs.writeFileSync(values.out, writeFileBundle(files));
process.stdout.write(`gcc-wasm-inputs: ${files.length} files -> ${path.relative(ROOT, values.out)}\n`);
