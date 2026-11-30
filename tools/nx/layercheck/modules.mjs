// The module manifests of a repository root, read for the layer rules.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { parse } from 'smol-toml';

// Roots of `tools/patchkit/modroots.py`: the two core roots, the shipped roots and every repository root.
export const CORE_ROOTS = ['runtime', 'services'];
export const REPO_ROOTS = ['modules', ...CORE_ROOTS, 'tests/fixtures/modules'];

/** Path relative to `root`, with `/` separators. */
export const rel = (root, p) => relative(root, p).split(sep).join('/');

/** Path relative to `root`, or the path itself outside it (Python's `relative_to` with its fallback). */
export const relOrAbs = (root, p) => {
  const r = relative(root, p);
  return r.startsWith('..') || resolve(r) === r ? p.split(sep).join('/') : r.split(sep).join('/');
};

/** Python's non-strict `Path.resolve()`: symlinks of the part that exists are followed, the rest stays as written. */
export function realPath(p) {
  const abs = resolve(p);
  try {
    return realpathSync(abs);
  } catch {
    const up = dirname(abs);
    return up === abs ? abs : join(realPath(up), abs.slice(up.length + (up.endsWith(sep) ? 0 : 1)));
  }
}

/** True when `target` lies below `dir` (Python's `dir in target.parents`). */
export const below = (dir, target) => target.startsWith(dir.endsWith(sep) ? dir : dir + sep);

const byParts = (a, b) => {
  const x = a.split(sep);
  const y = b.split(sep);
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  }
  return x.length - y.length;
};

/** Every file under `dir` (symlinked folders are not entered), sorted by path components like Python's `sorted(rglob)`. */
export function filesUnder(dir) {
  const out = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() || (e.isSymbolicLink() && safeIsFile(p))) out.push(p);
    }
  };
  if (existsSync(dir)) walk(dir);
  return out.sort(byParts);
}

function safeIsFile(p) {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/** The modules (`module.toml` with `[module] id`) under the repository roots: `{ dir, manifest, text, mod, id }`. */
export function loadModules(root) {
  const out = [];
  for (const base of REPO_ROOTS) {
    for (const file of filesUnder(join(root, base))) {
      if (!file.endsWith(`${sep}module.toml`)) continue;
      const text = readFileSync(file, 'utf8');
      let manifest;
      try {
        manifest = parse(text);
      } catch {
        continue; // patchkit reports a broken manifest
      }
      if (manifest.module && 'id' in manifest.module) {
        out.push({ dir: join(file, '..'), manifest, text, mod: manifest.module, id: manifest.module.id });
      }
    }
  }
  return out;
}

/** `core` or `content` according to the repository root. */
export function classify(root, m) {
  const r = rel(root, m.dir);
  if (CORE_ROOTS.includes(r.split('/')[0])) return 'core';
  // The three private firmware proofs keep their manifests (category core, role adapter) in the fixtures root.
  if (r.startsWith('tests/fixtures/modules/') && m.mod.category === 'core') return 'core';
  return 'content';
}

const SOURCE_SUFFIXES = new Set(['.c', '.h', '.s', '.S', '.inc', '.rs']);
const suffix = (p) => {
  const base = p.split(sep).pop();
  const i = base.lastIndexOf('.');
  return i <= 0 ? '' : base.slice(i);
};

/** The `src` and `include` files of a module that are C, assembly or Rust sources. */
export function moduleSources(m) {
  const out = [];
  for (const sub of ['src', 'include']) {
    out.push(...filesUnder(join(m.dir, sub)).filter((p) => SOURCE_SUFFIXES.has(suffix(p))));
  }
  return out;
}

export { suffix };
