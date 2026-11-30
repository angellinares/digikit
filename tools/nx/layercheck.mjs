// The layer check (docs/ARCHITECTURE.md): who may include, link and depend on what. It reads manifests, sources and built objects of the repository and builds nothing;
// for the built objects of content modules it asks patchkit where the objects of this tree's sources are stored (`patchkit build --paths`).
//
//   node tools/nx/layercheck.mjs [--root DIR] [--boundary-report]        (mise run check:layers; workspace:layercheck, run by `lint`)
//
// Rules: roles, sources, objects, spans, apps, self-contained, arrows, service-crates, kind-free, platform, boundary-hook/-table/-abi, de-naming, imports (one file each in tools/nx/layercheck/).
// Every violation prints as `file:line: rule: what is wrong. Instead: what to do.`; exit 1 when there is one.
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boundaryReport } from './layercheck/boundary-report.mjs';
import { checkArrows } from './layercheck/arrows.mjs';
import { checkApps } from './layercheck/apps.mjs';
import { checkDeNaming } from './layercheck/de-naming.mjs';
import { checkImports } from './layercheck/imports.mjs';
import { checkKindFree } from './layercheck/kind-free.mjs';
import { realPath, loadModules } from './layercheck/modules.mjs';
import { checkPlatform } from './layercheck/platform.mjs';
import { checkCommittedObjects, checkObjects } from './layercheck/objects.mjs';
import { checkResidentBoundary } from './layercheck/resident-boundary.mjs';
import { checkRoles } from './layercheck/roles.mjs';
import { checkSelfContained } from './layercheck/self-contained.mjs';
import { checkServiceCrates } from './layercheck/service-crates.mjs';
import { checkSources } from './layercheck/sources.mjs';
import { checkSpans } from './layercheck/spans.mjs';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/** The violations of every rule, in the order of the rules above. */
export function check(root) {
  const mods = loadModules(root);
  return [
    ...checkRoles(root, mods),
    ...checkSources(root, mods),
    ...checkCommittedObjects(root, mods),
    ...checkObjects(root, mods),
    ...checkApps(root, mods),
    ...checkSpans(root, mods),
    ...checkImports(root),
    ...checkArrows(root),
    ...checkPlatform(root),
    ...checkResidentBoundary(root),
    ...checkServiceCrates(root),
    ...checkKindFree(root),
    ...checkSelfContained(root, mods),
    ...checkDeNaming(root),
  ];
}

function main() {
  const at = process.argv.indexOf('--root');
  const root = realPath(at > 0 ? resolve(process.argv[at + 1]) : repo);
  if (process.argv.includes('--boundary-report')) {
    for (const line of boundaryReport(root)) console.log(line);
    return;
  }
  const found = check(root);
  for (const v of found) console.log(v.text);
  if (found.length > 0) {
    console.error(`layercheck: ${found.length} violation(s); the layers are in docs/ARCHITECTURE.md`);
    process.exit(1);
  }
  console.log('layercheck: the layering holds');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
