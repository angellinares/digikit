// Layer check in TypeScript, ported rule by rule from tools/devtools/layercheck.py (docs/ARCHITECTURE.md).
//
//   node tools/nx/layercheck.mjs [--root DIR]        (workspace:layercheck-ts, run by `lint`)
//
// Ported rules (same messages as the Python reference, which still runs every rule): roles, spans, apps, imports, de-naming, arrows, platform, resident boundary, service-crates, kind-free.
// Every violation prints as `file:line: rule: what is wrong. Instead: what to do.`; exit 1 when there is one.
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkArrows } from './layercheck/arrows.mjs';
import { checkApps } from './layercheck/apps.mjs';
import { checkDeNaming } from './layercheck/de-naming.mjs';
import { checkImports } from './layercheck/imports.mjs';
import { checkKindFree } from './layercheck/kind-free.mjs';
import { loadModules } from './layercheck/modules.mjs';
import { checkPlatform } from './layercheck/platform.mjs';
import { checkResidentBoundary } from './layercheck/resident-boundary.mjs';
import { checkRoles } from './layercheck/roles.mjs';
import { checkServiceCrates } from './layercheck/service-crates.mjs';
import { checkSpans } from './layercheck/spans.mjs';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/** The violations of the ported rules, in the order of the Python reference. */
export function check(root) {
  const mods = loadModules(root);
  return [
    ...checkRoles(root, mods),
    ...checkApps(root, mods),
    ...checkSpans(root, mods),
    ...checkImports(root),
    ...checkArrows(root),
    ...checkPlatform(root),
    ...checkResidentBoundary(root),
    ...checkServiceCrates(root),
    ...checkKindFree(root),
    ...checkDeNaming(root),
  ];
}

function main() {
  const at = process.argv.indexOf('--root');
  const found = check(at > 0 ? resolve(process.argv[at + 1]) : repo);
  for (const v of found) console.log(v.text);
  if (found.length > 0) {
    console.error(`layercheck-ts: ${found.length} violation(s); the layers are in docs/ARCHITECTURE.md`);
    process.exit(1);
  }
  console.log('layercheck-ts: the layering holds (ported rules)');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
