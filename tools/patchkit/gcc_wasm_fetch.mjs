#!/usr/bin/env node
// Puts the WebAssembly module toolchain into dist/gcc-wasm/ (cc1, as, ld, nm, objcopy as .wasm, include/, libgcc-cf54418.a, toolchain.json):
// downloads the release asset that tools/patchkit/gcc-wasm.lock.json pins, checks its sha256 and unpacks it. Nothing is built here: the asset
// is built once by the gcc-wasm workflow (.github/workflows/gcc-wasm.yml, tools/patchkit/gcc_wasm_build.sh).
//   node tools/patchkit/gcc_wasm_fetch.mjs [--out DIR] [--lock FILE]    (the Nx target `patchkit:gcc-wasm-fetch`)
//   node tools/patchkit/gcc_wasm_fetch.mjs --key                        prints what the target's cache key reads besides the lock file
// DIGI_GCC_WASM_DIR=PATH uses a local build instead (the `out/` folder of gcc_wasm_build.sh, e.g. out/gcc-wasm/out) until the asset is published.
// toolchain.json says which toolchain it is: { version, sha256, source }, where `version` and `sha256` are the toolchain id the compiler keys its caches on.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const { values } = parseArgs({
  options: {
    out: { type: 'string', default: path.join(ROOT, 'dist/gcc-wasm') },
    lock: { type: 'string', default: path.join(ROOT, 'tools/patchkit/gcc-wasm.lock.json') },
    key: { type: 'boolean', default: false },
  },
});
const TOOLS = ['cc1', 'as', 'ld', 'nm', 'objcopy'].map((n) => `${n}.wasm`);
const local = process.env.DIGI_GCC_WASM_DIR ? path.resolve(process.env.DIGI_GCC_WASM_DIR) : undefined;

function die(message) {
  process.stderr.write(`gcc-wasm-fetch: ${message}\n`);
  process.exit(1);
}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

if (values.key) {
  // a local build is not a declared input: its tool files' sizes and times stand for it
  const stat = (f) => {
    const s = fs.statSync(path.join(local, f), { throwIfNoEntry: false });
    return s ? `${f}:${s.size}:${s.mtimeMs}` : `${f}:missing`;
  };
  process.stdout.write(local ? `${local}\n${TOOLS.map(stat).join('\n')}\n` : 'asset\n');
  process.exit(0);
}

const lock = JSON.parse(fs.readFileSync(values.lock, 'utf8'));
const out = path.resolve(values.out);
const staging = `${out}.tmp-${process.pid}`;
fs.rmSync(staging, { recursive: true, force: true });
fs.mkdirSync(staging, { recursive: true });

let info;
if (local) {
  for (const f of TOOLS) {
    if (!fs.existsSync(path.join(local, f)))
      die(`${local} has no ${f}: point DIGI_GCC_WASM_DIR at the out/ folder of gcc_wasm_build.sh`);
    fs.copyFileSync(path.join(local, f), path.join(staging, f));
  }
  fs.cpSync(path.join(local, 'include'), path.join(staging, 'include'), { recursive: true });
  // gcc_wasm_build.sh copies the ColdFire libgcc into out/; an older local build has it only in the native toolchain
  const libgcc = [
    path.join(local, 'libgcc-cf54418.a'),
    path.join(ROOT, 'out/tools/m68k-elf/lib/libgcc-cf54418.a'),
  ].find((f) => fs.existsSync(f));
  if (!libgcc)
    die(
      'no libgcc-cf54418.a: build the native m68k toolchain (pk_toolchains m68k) or use a build of gcc_wasm_build.sh',
    );
  fs.copyFileSync(libgcc, path.join(staging, 'libgcc-cf54418.a'));
  const hash = createHash('sha256');
  for (const f of TOOLS) hash.update(fs.readFileSync(path.join(staging, f)));
  info = { version: 'local', sha256: hash.digest('hex'), source: local };
} else {
  const { url, sha256: want } = lock.asset ?? {};
  if (!url || !want)
    die(
      `the toolchain asset is not published yet (the url and sha256 in ${path.relative(ROOT, values.lock)} are empty): build it with the gcc-wasm workflow, ` +
        'or set DIGI_GCC_WASM_DIR to a local build (the out/ folder of tools/patchkit/gcc_wasm_build.sh).',
    );
  const response = await fetch(url);
  if (!response.ok) die(`${url}: ${response.status} ${response.statusText}`.trim());
  const bytes = new Uint8Array(await response.arrayBuffer());
  const got = sha256(bytes);
  if (got !== want) die(`${url}: sha256 ${got} is not the pinned ${want}`);
  const archive = path.join(staging, 'asset.tar.gz');
  fs.writeFileSync(archive, bytes);
  const tar = spawnSync('tar', ['-xzf', archive, '-C', staging, '--strip-components=1', '--exclude=asset.tar.gz'], {
    stdio: 'inherit',
  });
  if (tar.status !== 0) die('tar could not unpack the asset');
  fs.rmSync(archive);
  for (const f of TOOLS) if (!fs.existsSync(path.join(staging, f))) die(`the asset has no ${f}`);
  info = { version: lock.version, sha256: want, source: url };
}
fs.writeFileSync(path.join(staging, 'toolchain.json'), `${JSON.stringify(info, null, 2)}\n`);
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.renameSync(staging, out);
process.stdout.write(`gcc-wasm: ${info.version} ${info.sha256.slice(0, 12)} -> ${path.relative(ROOT, out)}\n`);
