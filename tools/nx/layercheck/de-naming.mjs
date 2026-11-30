// Rule `de-naming`: no file under runtime/ (manifests, build files, sources; comments stripped) names a service, and a `requires` of a
// runtime/ manifest names only modules under runtime/.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stripComments } from './comments.mjs';
import { filesUnder, loadModules, rel, suffix } from './modules.mjs';
import { lineOf, splitlines, violation } from './violation.mjs';

const SUFFIXES = new Set(['.toml', '.json', '.s', '.S', '.inc', '.c', '.h', '.rs', '.mjs', '.py']);
const SKIP_DIRS = new Set(['tests', 'build', 'target', 'node_modules', 'out']);
const SKIP_FILES = new Set(['Cargo.lock']);
// Files that may name a service, with the reason. The runtime crate links the service crates (the one place the core reaches them);
// a project record lists the service modules its device tests load (test wiring, not code of the layer).
const ALLOWED = [
  ['runtime/core/src/rs/Cargo.toml', 'the runtime links the service crates'],
  ['runtime/core/src/rs/src/package/gen_services.rs', 'the generated service table'],
  ['runtime/core/src/rs/src/package/handlers.rs', 'the one place the core reaches a service'],
  ['runtime/core/src/rs/src/package/handlers/', 'host tests of handlers.rs'],
  [
    'runtime/core/owners.toml',
    'the owners of the runtime crates (patchkit owners), including the service crates linked into it',
  ],
  [
    'runtime/core/project.json',
    'test-assembly packs the services it reads; the records list the services a device test loads',
  ],
  ['runtime/platform/dynfx/project.json', 'runtimeAcceptance modules: the services its device tests load'],
  ['runtime/platform/introblank/project.json', 'runtimeAcceptance modules: the services its device test loads'],
];

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function allowed(path) {
  return ALLOWED.some(([a]) => path === a || (a.endsWith('/') && path.startsWith(a)));
}

export function checkDeNaming(root) {
  const servicesDir = join(root, 'services');
  const names = existsSync(servicesDir)
    ? readdirSync(servicesDir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort()
    : [];
  if (names.length === 0) return [];
  const alt = names.map(escape).join('|');
  const pat = new RegExp(`core/services/|(?<![\\w/.-])services/(?:${alt})/|\\bdkrt_svc_(?:${alt})\\b`);
  const mods = loadModules(root);
  const runtimeIds = new Set(mods.filter((m) => rel(root, m.dir).startsWith('runtime/')).map((m) => m.id));
  const out = [];
  for (const f of filesUnder(join(root, 'runtime'))) {
    const path = rel(root, f);
    const name = path.split('/').pop();
    const ext = suffix(f);
    if (!SUFFIXES.has(ext) || SKIP_FILES.has(name)) continue;
    // Skipped on purpose (documents and data, not code of the layer):
    // - other JSON (test vectors, package manifests): data; project.json is read because its records wire modules;
    // - `*.dko.json`: built objects, derived from sources that this rule already reads;
    // - Markdown and other non-code suffixes: prose may name a service to explain it;
    // - SKIP_DIRS: `tests` load services as fixtures (test wiring), the rest is generated or vendored output.
    if (ext === '.json' && name !== 'project.json') continue;
    if (
      path
        .split('/')
        .slice(1)
        .some((p) => SKIP_DIRS.has(p)) ||
      name.endsWith('.dko.json')
    )
      continue;
    if (allowed(path)) continue;
    const text = readFileSync(f, 'utf8');
    splitlines(stripComments(text, ext, path)).forEach((line, i) => {
      if (pat.test(line)) {
        out.push(
          violation(
            `${path}:${i + 1}`,
            'de-naming',
            'the platform or the runtime core names a service',
            'name the concept (a registry, a window, a slot) and let the service register itself; a loaded service belongs in a test record or in DENAME_ALLOWED with a reason',
          ),
        );
      }
    });
  }
  for (const m of mods) {
    if (!rel(root, m.dir).startsWith('runtime/')) continue;
    for (const dep of m.manifest.module?.requires ?? []) {
      if (!runtimeIds.has(dep)) {
        out.push(
          violation(
            `${rel(root, m.dir)}/module.toml:${lineOf(m.text, dep)}`,
            'de-naming',
            `\`requires\` names ${dep}, which is not a module under runtime/`,
            'a runtime module requires only runtime modules',
          ),
        );
      }
    }
  }
  return out;
}
