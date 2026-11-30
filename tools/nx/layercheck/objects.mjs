// Rule `objects`: the undefined symbols of the built objects of apps and content modules are SDK imports, dkrt_*, dk_ui_*, dk_app_* or the SHARC externs the SDK documents;
// a symbol never names a firmware anchor, and `[object.externs]` never maps one. Objects of content modules are build output, never committed.
// For the built objects of content modules it asks patchkit where the objects of this tree's sources are stored (`patchkit build --paths`).
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parse } from 'smol-toml';
import { classify, filesUnder, realPath, rel, relOrAbs, suffix } from './modules.mjs';
import { lineOf, violation } from './violation.mjs';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
// Content modules that patch the firmware themselves (they have [[op]] and anchor externs by design: patchkit's own example of a hook;
// the test service takes a raw hook like a core service file does). They are exempt from the objects and apps rules.
const FIRMWARE_PATCH_MODULES = new Set(['test/registry-demo', 'test/svc-test', 'test/local-step']);
const ANCHOR = /^(cf|dsp|hook|pk)\./;
const EXTERN_DOC = /\.EXTERN\s+([A-Za-z_][A-Za-z0-9_]*)/g;

/** (the SDK's import names, the SHARC externs that sdk/dsp/contract and sdk/templates document). */
function sdkSymbols(root) {
  const sdk = join(root, 'sdk/sdk.toml');
  const imports = new Set(existsSync(sdk) ? (parse(readFileSync(sdk, 'utf8')).import ?? []).map((i) => i.name) : []);
  const externs = new Set();
  for (const d of ['sdk/dsp/contract', 'sdk/templates']) {
    for (const p of filesUnder(join(root, d))) {
      if (!['.s', '.inc', '.asm'].includes(suffix(p))) continue;
      for (const m of readFileSync(p, 'utf8').matchAll(EXTERN_DOC)) externs.add(m[1]);
    }
  }
  return [imports, externs];
}

/**
 * `patchkit build --paths` (through tools/patchkit/patchkit.py, which builds and runs the binary): the cache entry of each object for the
 * sources of this tree (nothing is built), by module directory. null when `root` is not this checkout (the tests' trees) or patchkit
 * cannot answer; then a note says the objects of content modules are not checked.
 */
function storedObjects(root) {
  if (realPath(root) !== realPath(repo)) return null;
  try {
    const done = spawnSync('uv', ['run', 'python', '-m', 'tools.patchkit.patchkit', 'build', '--paths'], {
      cwd: repo,
      encoding: 'utf8',
      maxBuffer: 1 << 28,
    });
    if (done.error) throw done.error;
    if (done.status !== 0) {
      const lines = (done.stderr || done.stdout || '').trim().split('\n');
      throw new Error(lines[0] || `exit status ${done.status}`);
    }
    const data = JSON.parse(done.stdout);
    return Object.fromEntries(Object.entries(data).map(([key, files]) => [realPath(join(root, key)), files]));
  } catch (e) {
    console.error(
      `layercheck: the objects of content modules are not checked: patchkit build --paths failed: ${e.message}`,
    );
    return null;
  }
}

/**
 * Where the built object `relPath` of the module is: in the module for `core/*`. For a content module it is the cache entry of this
 * tree's sources from `stored` (undefined when not built for them), or, without `stored`, `out/cache/dko/<id>/<path>`.
 */
function objectPath(root, m, relPath, stored) {
  if (classify(root, m) === 'core') return join(m.dir, relPath);
  if (stored !== null) return stored[realPath(m.dir)]?.[relPath]; // an entry of other sources (another worktree shares out/) is never read
  return join(root, 'out/cache/dko', m.id, relPath);
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Objects of content modules and fixtures are build output (the cache); only `core/*` objects are committed. */
export function checkCommittedObjects(root, mods) {
  const out = [];
  for (const m of mods) {
    if (classify(root, m) === 'core') continue;
    for (const f of filesUnder(m.dir).filter((p) => p.endsWith('.dko.json'))) {
      out.push(
        violation(
          `${rel(root, f)}:1`,
          'objects',
          `${m.id} is a content module and has an object file in its tree`,
          'delete it; `patchkit build` and `patchkit pack` keep the objects in out/cache/dko',
        ),
      );
    }
  }
  return out;
}

export function checkObjects(root, mods) {
  const out = [];
  const [imports, sdkExterns] = sdkSymbols(root);
  const serviceAbi = join(root, 'runtime/core/abi/src/core_imports.rs');
  const serviceImports = new Set(
    existsSync(serviceAbi) ? [...readFileSync(serviceAbi, 'utf8').matchAll(/^\s*fn (\w+)\(/gm)].map((m) => m[1]) : [],
  );
  const stored = storedObjects(root);
  for (const m of mods) {
    const kind = classify(root, m);
    const isApp = kind === 'core' && m.mod.role === 'app';
    if ((kind === 'core' && !isApp) || FIRMWARE_PATCH_MODULES.has(m.id)) continue;
    const mrel = rel(root, m.dir);
    const explicitImports = new Set(
      (m.manifest.service_import ?? [])
        .flatMap((binding) => binding.names ?? [])
        .filter((name) => !serviceImports.has(name) && !name.startsWith('dkc_') && !name.startsWith('dk_service_')),
    );
    if (m.mod.role === 'service') for (const n of serviceImports) explicitImports.add(n);
    for (const obj of m.manifest.object ?? []) {
      for (const [sym, anchor] of Object.entries(obj.externs ?? {})) {
        out.push(
          violation(
            `${mrel}/module.toml:${lineOf(m.text, sym)}`,
            'objects',
            `${m.id} maps its symbol ${sym} to the firmware anchor ${anchor}`,
            'call an SDK import or an adapter export; anchors are resolved only by adapters',
          ),
        );
      }
      const path = objectPath(root, m, obj.path ?? '', stored);
      if (!path) continue; // not built for these sources: nothing to read
      let data;
      try {
        data = JSON.parse(readFileSync(path, 'utf8'));
      } catch {
        continue; // not built (nothing to read) or not an object
      }
      for (const s of isObject(data) ? (data.symbols ?? []) : []) {
        const name = s.name;
        if (s.section !== undefined && s.section !== null) continue;
        const ok =
          imports.has(name) ||
          explicitImports.has(name) ||
          sdkExterns.has(name) ||
          ['dkrt_', 'dk_ui_', 'dk_app_', 'dkm_'].some((p) => name.startsWith(p));
        if (ANCHOR.test(name) || !ok) {
          out.push(
            violation(
              `${relOrAbs(root, path)}:1`,
              'objects',
              `the object of ${m.id} needs the symbol ${name}, which is neither a declared import nor a permitted adapter export`,
              'use the SDK, a [[service_import]] declaration or an adapter export; a firmware anchor belongs to an adapter',
            ),
          );
        }
      }
    }
  }
  return out;
}
