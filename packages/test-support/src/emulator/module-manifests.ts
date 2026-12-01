import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'smol-toml';
import { repoRoot } from '../index.ts';

/** The parts of a `module.toml` that the dev loop and the DSP mode read. */
export interface ModuleManifest {
  id: string;
  dir: string;
  /** `[module] type`: `machine`, `fx`, `framework`, `tool`, ... */
  type?: string;
  /** `[module] category`: `core` for the modules of the runtime and the patch sets. */
  category?: string;
  /** `[module] role`: `service` for a module that packs to a `.dks`. */
  role?: string;
  requires: string[];
  /** `[[object]]`: where each object is placed. */
  objects: { place?: string }[];
}

/** Module roots of the repository, as `tools/patchkit/modroots.py` lists them (relative to the repository root). */
export const MODULE_ROOTS = ['modules', 'runtime', 'services', 'tests/fixtures/modules'] as const;

const cache = new Map<string, Map<string, ModuleManifest>>();

/** Every module below ROOT by id (cached per root). Two modules with one id are an error. */
export function moduleManifests(root: string = repoRoot()): Map<string, ModuleManifest> {
  const known = cache.get(root);
  if (known) return known;
  const found = new Map<string, ModuleManifest>();
  for (const sub of MODULE_ROOTS) {
    const base = path.join(root, sub);
    if (!fs.existsSync(base)) continue;
    for (const file of fs.globSync('**/module.toml', {
      cwd: base,
      exclude: (name) => name === 'node_modules' || name === 'target' || name === 'build',
    })) {
      const dir = path.dirname(path.join(base, file));
      const doc = parse(fs.readFileSync(path.join(base, file), 'utf8')) as {
        module?: Record<string, unknown>;
        object?: { place?: string }[];
      };
      const m = doc.module ?? {};
      const id = String(m.id ?? '');
      if (!id) continue;
      const other = found.get(id);
      if (other) throw new Error(`duplicate module id ${id}: ${other.dir} and ${dir}`);
      found.set(id, {
        id,
        dir,
        type: m.type as string | undefined,
        category: m.category as string | undefined,
        role: m.role as string | undefined,
        requires: Array.isArray(m.requires) ? m.requires.map(String) : [],
        objects: (doc.object ?? []).map((o) => ({ place: o.place })),
      });
    }
  }
  cache.set(root, found);
  return found;
}

/** The manifest of a module id; throws on an unknown id. */
export function readManifest(id: string, root?: string): ModuleManifest {
  const m = moduleManifests(root).get(id);
  if (!m) throw new Error(`unknown module ${JSON.stringify(id)}`);
  return m;
}

/** The roots and everything they require, each once, in discovery order. */
export function closureOf(roots: readonly string[], read: (id: string) => ModuleManifest = readManifest): string[] {
  const seen: string[] = [];
  const todo = [...roots];
  while (todo.length) {
    const id = todo.shift()!;
    if (seen.includes(id)) continue;
    seen.push(id);
    todo.push(...read(id).requires);
  }
  return seen;
}
