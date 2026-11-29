// Copies the WebAssembly module toolchain into the site's public assets, next to patchkit.wasm: public/gcc-wasm/{cc1,as,ld,nm,objcopy}.wasm,
// toolchain.json (from dist/gcc-wasm, the target `patchkit:gcc-wasm`) and inputs.bin (dist/gcc-wasm-inputs, `patchkit:gcc-wasm-inputs`). The site's
// `WasmModuleCompiler` loads them from `${BASE}gcc-wasm/`. Nx target `@digi/web:gcc-wasm-public`.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const out = path.join(root, 'apps/web/public/gcc-wasm');
const files = [
  ...['cc1', 'as', 'ld', 'nm', 'objcopy'].map((t) => [`dist/gcc-wasm/${t}.wasm`, `${t}.wasm`]),
  ['dist/gcc-wasm/toolchain.json', 'toolchain.json'],
  ['dist/gcc-wasm-inputs/inputs.bin', 'inputs.bin'],
];
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
for (const [from, name] of files) {
  const src = path.join(root, from);
  if (!fs.existsSync(src)) {
    process.stderr.write(`gcc-wasm-public: ${from} is missing: pnpm nx:pilot run patchkit:gcc-wasm-inputs\n`);
    process.exit(1);
  }
  fs.copyFileSync(src, path.join(out, name));
}
process.stdout.write(`gcc-wasm-public: ${files.length} files -> apps/web/public/gcc-wasm\n`);
