// Env-registry check: every SHARC_* and DIGI_* environment name in the tracked Rust, TypeScript and Python sources must be listed in
// config/env-registry.json.
//
//   node tools/nx/env-registry.mjs
//
// A name is any quoted string literal that starts with the SHARC_ or DIGI_ prefix, in tracked .rs, .ts, .tsx, .mjs and .py files.
// The registry has `vars` (name -> owner and purpose), `prefixes` (names built at run time from a prefix) and `not_env` (names that
// look like variables but are not). An unlisted name fails the check with a `file:line:` line at its first mention.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const LITERAL = /["'`]((?:SHARC|DIGI)_[A-Z0-9_]+)["'`]/g;
const GLOBS = ['*.rs', '*.ts', '*.tsx', '*.mjs', '*.py'];

/** Name -> first `file:line` that holds it, over `files` (read with `readText`, which returns undefined for a missing file). */
export function namesInSources(files, readText) {
  const found = new Map();
  for (const rel of files) {
    const text = readText(rel);
    if (text === undefined) continue;
    text.split('\n').forEach((line, i) => {
      for (const m of line.matchAll(LITERAL)) if (!found.has(m[1])) found.set(m[1], `${rel}:${i + 1}`);
    });
  }
  return found;
}

/** The sorted names that are neither in `vars` or `not_env` nor start with a `prefixes` entry. */
export function unlisted(found, registry) {
  const known = new Set([...Object.keys(registry.vars), ...Object.keys(registry.not_env ?? {})]);
  const prefixes = Object.keys(registry.prefixes ?? {});
  return [...found.keys()].filter((n) => !known.has(n) && !prefixes.some((p) => n.startsWith(p))).sort();
}

/** The report lines for the unlisted names. */
export function report(found, registry) {
  return unlisted(found, registry).map(
    (name) =>
      `${found.get(name)}: env-registry: ${name} is not in config/env-registry.json. ` +
      'Instead: add it with an owner and a purpose (or to `prefixes` / `not_env`).',
  );
}

function main() {
  const registry = JSON.parse(readFileSync(join(root, 'config/env-registry.json'), 'utf8'));
  const files = execFileSync('git', ['ls-files', '-z', ...GLOBS], { cwd: root, maxBuffer: 1 << 28 })
    .toString()
    .split('\0')
    .filter(Boolean);
  const readText = (rel) => {
    try {
      return readFileSync(join(root, rel), 'utf8');
    } catch {
      return undefined;
    }
  };
  const lines = report(namesInSources(files, readText), registry);
  for (const line of lines) console.log(line);
  if (lines.length > 0) process.exit(1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
