#!/usr/bin/env node
// What the WebAssembly module toolchain is built against, as stable text: the native m68k toolchain's versions and the hash of its ColdFire
// libgcc (gcc's configure probes the native assembler, so a different one builds different wasm tools), and the host kind.
// Read by the cache key of the Nx target `patchkit:gcc-wasm` (`{ "runtime": ... }`); fails when the native toolchain is not built
// (`uv run python -m tools.patchkit.pk_toolchains m68k`).
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';

const status = spawnSync('uv', ['run', 'python', '-m', 'tools.patchkit.pk_toolchains', 'status'], { encoding: 'utf8' });
if (status.status !== 0) {
  process.stderr.write(`gcc-wasm-identity: pk_toolchains status failed\n${status.stderr}`);
  process.exit(1);
}
const info = JSON.parse(status.stdout);
if (!info.m68k_elf_gcc || !info.libgcc_cf54418) {
  process.stderr.write(
    'gcc-wasm-identity: the native m68k toolchain is not built: uv run python -m tools.patchkit.pk_toolchains m68k\n',
  );
  process.exit(1);
}
const libgcc = createHash('sha256').update(fs.readFileSync(info.libgcc_cf54418)).digest('hex');
process.stdout.write(
  `${info.m68k_elf_gcc}\n${info.m68k_elf_ld ?? ''}\nlibgcc-cf54418 ${libgcc}\nhost ${os.platform()}-${os.arch()}\n`,
);
