// Rule `sources`: content modules and apps include only their own files and the SDK; only adapters and the installer include the firmware bindings.
// C, ColdFire and SHARC assembly (`#include`, `.include`) and Rust (`dkfw`, path dependencies) are read.
import { readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'smol-toml';
import { CORE_ROOTS, below, classify, filesUnder, moduleSources, realPath, rel, suffix } from './modules.mjs';
import { FOLDER_ROLES } from './roles.mjs';
import { lineOf, splitlines, violation } from './violation.mjs';

// The include search path of the module builds: the tool's own copy, whatever tree is checked.
const PINS = join(dirname(fileURLToPath(import.meta.url)), '../../patchkit/toolchain/pins.toml');

// Headers of the core layers an app may include.
const APP_HEADERS = new Set(['dkrt.h', 'dk_ui_core.h']);
const INC_C = /^\s*#\s*include\s*([<"])([^>"]+)[>"]/;
const INC_ASM = /^\s*\.include\s+"([^"]+)"/;
const RS_FW = /\bdkfw\s*::|\bextern\s+crate\s+dkfw\b/;

const isFile = (p) => {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
};

/** Finds the file an include names, with the search path of the module builds (the lists in tools/patchkit/toolchain/pins.toml). */
function resolver(root) {
  const pins = parse(readFileSync(PINS, 'utf8')).include;
  const globalDirs = [...new Set([...pins.cf, ...pins.sharc])].map((d) => join(root, d));
  return (name, file, mod, quoted) => {
    const dirs = [
      ...(quoted ? [dirname(file)] : []),
      join(mod.dir, 'src'),
      join(mod.dir, 'build/gen'),
      mod.dir,
      ...globalDirs,
    ];
    for (const d of dirs) {
      const p = resolve(d, name);
      if (isFile(p)) return realPath(p);
    }
    return null;
  };
}

export function checkSources(root, mods) {
  const out = [];
  const find = resolver(root);
  const fwDir = realPath(join(root, 'ports/bindings'));
  const runtimeInc = realPath(join(root, 'runtime/core/include'));
  const adapterDirs = FOLDER_ROLES.filter(([, role]) => role === 'adapter').map(([folder]) =>
    realPath(join(root, folder)),
  );
  const coreDirs = [...CORE_ROOTS.map((folder) => realPath(join(root, folder))), fwDir];
  const runtimeSdk = realPath(join(root, 'runtime/core/sdk'));
  const serviceSdk = realPath(join(root, 'runtime/core/svc-rt'));
  const allModDirs = mods.map((m) => [realPath(m.dir), m]);
  const fixtures = realPath(join(root, 'tests/fixtures/modules'));
  const sdk = realPath(join(root, 'sdk'));
  for (const m of mods) {
    const kind = classify(root, m);
    const role = m.mod.role;
    const isApp = kind === 'core' && role === 'app';
    if (kind === 'core' && !isApp) continue; // installer and adapters may use the firmware bindings; the runtime's own rule is `platform`
    const who = isApp ? 'an app' : role === 'service' ? 'a service file' : 'a content module';
    const own = realPath(m.dir);
    for (const f of moduleSources(m)) {
      splitlines(readFileSync(f, 'utf8')).forEach((line, i) => {
        const where = `${rel(root, f)}:${i + 1}`;
        if (suffix(f) === '.rs') {
          if (RS_FW.test(line)) {
            out.push(
              violation(
                where,
                'sources',
                `${who} (${m.id}) uses the firmware crate dkfw`,
                "call the adapter's API (<dk/...> or an export of core/runtime); the firmware bindings belong to adapters",
              ),
            );
          }
          return;
        }
        let name = null;
        let quoted = false;
        const inc = INC_C.exec(line);
        if (inc) {
          name = inc[2];
          quoted = inc[1] === '"';
        } else {
          const asm = INC_ASM.exec(line);
          if (asm) {
            name = asm[1];
            quoted = true;
          }
        }
        if (name === null) return;
        const target = find(name, f, m, quoted);
        if (target === null) return; // a system header, or a file patchkit reports
        if (below(own, target) || below(sdk, target)) return;
        const base = basename(name);
        if (below(fwDir, target)) {
          out.push(
            violation(
              where,
              'sources',
              `${who} (${m.id}) includes the firmware binding ${name}`,
              'use the SDK (<dk/...>) or move the firmware access into an adapter and call it by an exported function',
            ),
          );
        } else if (below(runtimeInc, target) || adapterDirs.some((d) => below(d, target))) {
          if (isApp && APP_HEADERS.has(base)) return;
          out.push(
            violation(
              where,
              'sources',
              `${who} (${m.id}) includes ${name}, a header of a core layer`,
              `include only <dk/...>${isApp ? ' (an app may add dkrt.h and dk_ui_core.h)' : ''}`,
            ),
          );
        } else {
          const foreign = allModDirs.find(([d]) => below(d, target))?.[1];
          if (foreign && below(fixtures, own) && below(fixtures, realPath(foreign.dir))) return; // a fixture variant includes the source of its base fixture
          out.push(
            violation(
              where,
              'sources',
              `${who} (${m.id}) includes ${name}${foreign ? ` of module ${foreign.id}` : ' outside its own files and the SDK'}`,
              "include only <dk/...> and the module's own files",
            ),
          );
        }
      });
    }
    // Rust dependencies
    for (const cargo of filesUnder(m.dir).filter((p) => basename(p) === 'Cargo.toml')) {
      if (rel(m.dir, cargo).split('/').includes('target')) continue;
      const ctext = readFileSync(cargo, 'utf8');
      let data;
      try {
        data = parse(ctext);
      } catch {
        continue;
      }
      for (const table of ['dependencies', 'dev-dependencies', 'build-dependencies']) {
        for (const [dep, spec] of Object.entries(data[table] ?? {})) {
          const path = spec && typeof spec === 'object' && !Array.isArray(spec) ? spec.path : undefined;
          const target = path ? realPath(resolve(dirname(cargo), path)) : null;
          const bad =
            dep === 'dkfw' ||
            (target !== null &&
              target !== own &&
              !below(own, target) &&
              coreDirs.some((d) => below(d, target)) &&
              target !== runtimeSdk &&
              !(role === 'service' && target === serviceSdk));
          if (bad) {
            out.push(
              violation(
                `${rel(root, cargo)}:${lineOf(ctext, dep)}`,
                'sources',
                `${who} (${m.id}) depends on the core crate ${dep}`,
                'depend only on dkrt-sdk (the Rust view of the SDK); firmware bindings belong to adapters',
              ),
            );
          }
        }
      }
    }
  }
  return out;
}
