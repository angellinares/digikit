// Rust text of the runtime crate and the service crates, read the way the Rust rules scan it.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { filesUnder, rel } from './modules.mjs';
import { splitlines } from './violation.mjs';

export const RT_SRC = 'runtime/core/src/rs/src';
export const RT_ABI_SRC = 'runtime/core/abi/src';
export const HANDLER_FILES = ['package/handlers.rs', 'package/gen_services.rs'];
export const ARROW_CORE_HINT =
  'call the service through the Service trait (handlers.rs `Services`) or list its C entry point in `handlers::exports`';

/** The firmware crate named as `dkfw::` or `extern crate dkfw`. */
export const namesFirmware = (line) => /\bdkfw\s*::|\bextern\s+crate\s+dkfw\b/.test(line);
/** A branch on the device id against a number. */
export const comparesDevice = (line) =>
  /\b(?:device|device_id)\s*\(\s*\)\s*[!=]=\s*\d|\bprofile\s*\(\s*\)\s*\.\s*id\s*[!=]=\s*\d/.test(line);

export const isDir = (p) => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/** The source with `//` comments blanked (line numbers kept). */
export const rustWithoutComments = (text) => text.replace(/\/\/[^\n]*/g, (m) => ' '.repeat(m.length));

/** 1-based line of the character at `index`. */
export const lineAt = (text, index) => text.slice(0, index).split('\n').length;

/** The `.rs` files under `base` (relative to `root`): `{ path, r }` with `r` the path below `base`, sorted like Python's `rglob`. */
export function rustFiles(root, base) {
  const dir = join(root, base);
  if (!isDir(dir)) return [];
  return filesUnder(dir)
    .filter((p) => p.endsWith('.rs'))
    .map((path) => ({ path, r: rel(dir, path) }));
}

/** The comment-free lines of a Rust file. */
export const rustLines = (path) => splitlines(rustWithoutComments(readFileSync(path, 'utf8')));

export const isFile = (p) => existsSync(p) && statSync(p).isFile();

/** A host-test file of the runtime crate: `tests.rs`, `*_tests.rs`, a `tests/` folder, the fakes and the test lock. */
export function isRuntimeTestFile(r) {
  const parts = r.split('/');
  const name = parts[parts.length - 1];
  return (
    parts.includes('tests') ||
    name === 'tests.rs' ||
    name.endsWith('_tests.rs') ||
    name.startsWith('fake_') ||
    name === 'test_lock.rs'
  );
}
