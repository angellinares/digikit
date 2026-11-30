// Rule `service-crates`: service crates reach the runtime only through dkrt-abi; the runtime reaches them only through its service table and `handlers::exports`.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'smol-toml';
import { filesUnder, rel } from './modules.mjs';
import {
  ARROW_CORE_HINT,
  HANDLER_FILES,
  RT_SRC,
  comparesDevice,
  isDir,
  isFile,
  namesFirmware,
  rustFiles,
  rustLines,
} from './rust-text.mjs';
import { lineOf, violation } from './violation.mjs';

const SERVICES = 'services';
// dkrt-svc-rows is the parameter row writers that machines and fx share; dkrt-svc-bitmap the firmware tile objects of lfo
const DEPS = new Set(['dkrt-abi', 'dkrt-sdk', 'dkneeds', 'dkrt-svc-rows', 'dkrt-svc-bitmap']);
const DEV_DEPS = new Set([...DEPS, 'dkrt-test-support', 'dkrt-svc-rt']);
// `dkrt_svc_rt` is the support crate of a service file (runtime/core/svc-rt), not a service
const CRATE_REF = /\bdkrt_svc_(?!rt\b)\w+/;
// The services that are folders of the runtime crate: none; every service is a crate (`services/NAME`).
const LOCAL_SERVICES = new Set();
const RUNTIME_REF = /\bdkrt::|\bextern\s+crate\s+dkrt\b/;
const RUNTIME_MANIFEST = 'runtime/core/src/rs/Cargo.toml';
const DEP_TABLES = ['dependencies', 'build-dependencies', 'dev-dependencies'];
const isTable = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** `{ label, key, real, spec }` of every dependency of a manifest: the three tables and the same under `[target.CFG.*]`.
 * A renamed dependency (`alias = { package = "dkrt-abi" }`) has its real crate name, not its key. */
function manifestDeps(data) {
  const out = [];
  const take = (label, table) => {
    for (const [key, spec] of Object.entries(table ?? {})) {
      out.push({ label, key, real: isTable(spec) ? (spec.package ?? key) : key, spec });
    }
  };
  for (const t of DEP_TABLES) take(t, data[t]);
  for (const [cfg, tables] of Object.entries(data.target ?? {})) {
    for (const t of DEP_TABLES) take(`target.${cfg}.${t}`, tables[t]);
  }
  return out;
}

/** dkrt-test-support and the `fake` feature of dkrt-link are for tests: dev-dependencies only. */
function testOnlyDeps(root, manifest, data, text) {
  const out = [];
  for (const { label, key, real, spec } of manifestDeps(data)) {
    if (label.endsWith('dev-dependencies')) continue;
    const fake = real === 'dkrt-link' && isTable(spec) && (spec.features ?? []).includes('fake');
    if (real === 'dkrt-test-support' || fake) {
      const what = real === 'dkrt-test-support' ? 'dkrt-test-support' : 'the fake feature of dkrt-link';
      out.push(
        violation(
          `${rel(root, manifest)}:${lineOf(text, key)}`,
          'service-crates',
          `${what} is a [${label}] entry`,
          'test fakes may be dev-dependencies of the runtime crate and of services only; they never reach the runtime object',
        ),
      );
    }
  }
  return out;
}

const subdirs = (dir) =>
  isDir(dir)
    ? readdirSync(dir)
        .sort()
        .map((n) => join(dir, n))
    : [];

export function checkServiceCrates(root) {
  const out = [];
  for (const crate of subdirs(join(root, SERVICES))) {
    const manifest = join(crate, 'Cargo.toml');
    if (!isFile(manifest)) continue;
    const text = readFileSync(manifest, 'utf8');
    const data = parse(text);
    for (const { label, key, real } of manifestDeps(data)) {
      const dev = label.endsWith('dev-dependencies');
      const allowed = dev ? DEV_DEPS : DEPS;
      // a service crate may list itself as a dev-dependency to switch on its `test-support` feature for its integration tests
      const own = dev && real === data.package?.name;
      if (!allowed.has(real) && !own) {
        const alias = key !== real ? ` (as ${key})` : '';
        out.push(
          violation(
            `${rel(root, manifest)}:${lineOf(text, key)}`,
            'service-crates',
            `the service crate depends on ${real}${alias} ([${label}])`,
            `a service crate depends only on ${[...allowed].sort().join(', ')}; reach the core through CoreApi (dkrt-abi), and put test fakes in dkrt-test-support`,
          ),
        );
      }
    }
    out.push(...testOnlyDeps(root, manifest, data, text));
    for (const f of filesUnder(crate).filter((p) => p.endsWith('.rs'))) {
      const parts = rel(crate, f).split('/');
      if (parts.includes('target')) continue;
      rustLines(f).forEach((line, i) => {
        const where = `${rel(root, f)}:${i + 1}`;
        // the service file (`dks/`) is where a service names firmware (`dks/src/fw.rs`); the neutral crate does not
        if (namesFirmware(line) && !parts.includes('dks')) {
          out.push(
            violation(
              where,
              'service-crates',
              'the service crate names the firmware crate dkfw',
              'use the Platform trait or CoreApi (dkrt-abi)',
            ),
          );
        }
        if (comparesDevice(line)) {
          out.push(
            violation(
              where,
              'service-crates',
              'the service crate compares the device id with a number',
              'ask the device profile through CoreApi or Platform',
            ),
          );
        }
        if (RUNTIME_REF.test(line)) {
          out.push(
            violation(
              where,
              'service-crates',
              'the service crate names the runtime crate',
              'take the core as a `&C` argument with `C: CoreApi`',
            ),
          );
        }
      });
    }
  }
  const rtManifest = join(root, RUNTIME_MANIFEST);
  if (isFile(rtManifest)) {
    const rtText = readFileSync(rtManifest, 'utf8');
    out.push(...testOnlyDeps(root, rtManifest, parse(rtText), rtText));
  }
  const local = join(root, RT_SRC, 'services');
  for (const d of subdirs(local)) {
    const name = d.split('/').pop();
    if (isDir(d) && !LOCAL_SERVICES.has(name)) {
      out.push(
        violation(
          rel(root, d),
          'service-crates',
          `the service ${name} is a folder of the runtime crate`,
          `no service is a folder of the runtime crate; put a service in a crate services/${name}`,
        ),
      );
    }
  }
  const modRs = join(local, 'mod.rs');
  if (isFile(modRs)) {
    rustLines(modRs).forEach((line, i) => {
      const m = /^\s*pub\s+mod\s+(\w+)/.exec(line);
      if (m && !LOCAL_SERVICES.has(m[1])) {
        out.push(
          violation(
            `${RT_SRC}/services/mod.rs:${i + 1}`,
            'service-crates',
            `services/mod.rs declares the service ${m[1]}`,
            'no service is a folder of the runtime crate; every service is a crate in services',
          ),
        );
      }
    });
  }
  for (const { path, r } of rustFiles(root, RT_SRC)) {
    if (HANDLER_FILES.includes(r) || r.startsWith('package/handlers/')) continue;
    rustLines(path).forEach((line, i) => {
      if (CRATE_REF.test(line)) {
        out.push(
          violation(
            `${RT_SRC}/${r}:${i + 1}`,
            'service-crates',
            'the core names a service crate outside handlers.rs and gen_services.rs',
            ARROW_CORE_HINT,
          ),
        );
      }
    });
  }
  return out;
}
