// Prints the pins of mise.toml that builds read, as a stable runtime input for Nx. A whole-file mise.toml input re-keyed every
// daemon and pack build (and, through their keys, every device test) when an unrelated dev tool was pinned.
// Sets: `rust` is `tools.rust`, the only pin that tools/nx/rust-env.mjs and the pack builders read. The m68k and SHARC toolchains are
// pinned in tools/patchkit/pk_toolchains.py, an input of its own.
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'smol-toml';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

export const toolchainPins = (set, root = ROOT) => {
  const tools = parse(readFileSync(join(root, 'mise.toml'), 'utf8')).tools ?? {};
  if (set === 'rust') return JSON.stringify({ rust: tools.rust ?? null });
  throw new Error(`unknown toolchain pin set: ${set}`);
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  console.log(toolchainPins(process.argv[2]));

// Nx runtime input for the rust pin.
export const RUST_PIN = { runtime: 'node tools/nx/toolchain-pins.mjs rust' };
