import fs from 'node:fs';
import path from 'node:path';
import { buildBaseImage } from '../card/card-store.ts';
import { cachedCard, cardKey, fileSha } from '../card/card-cache.ts';
import { moduleStorePathOf, type Device } from '../index.ts';
import { cardPortFile, servicePath } from '../rig/service-files.ts';
import type { ModuleManifest } from '../emulator/module-manifests.ts';

/** One file of the card store: its path in the store (below `digikit/`), the host file and the hash of its bytes. */
export interface CardEntry {
  path: string;
  file: string;
  sha: string;
}

/** The content of the card a request needs: the modules and what they need, the files of the store and which modules the card selects at boot. */
export interface CardPlan {
  modules: (CardEntry & { id: string; select: boolean })[];
  services: CardEntry[];
  port?: CardEntry;
  files: CardEntry[];
}

/** What is on a card, without host paths: what a later call compares to know whether the card changed and which modules differ. */
export interface PlanDigest {
  modules: Record<string, string>;
  services: Record<string, string>;
  port?: string;
  files: Record<string, string>;
  selection: string[];
}

const table = (entries: CardEntry[]): Record<string, string> => Object.fromEntries(entries.map((e) => [e.path, e.sha]));

export const selectionOf = (plan: CardPlan): string[] => plan.modules.filter((m) => m.select).map((m) => m.path);

export function digestOf(plan: CardPlan): PlanDigest {
  return {
    modules: table(plan.modules),
    services: table(plan.services),
    ...(plan.port ? { port: plan.port.sha } : {}),
    files: table(plan.files),
    selection: selectionOf(plan),
  };
}

/** What a card that holds `loaded` modules has to do to hold `wanted`. */
export type CardChange = { kind: 'none' } | { kind: 'modules'; paths: string[] } | { kind: 'boot'; reason: string };

const sameTable = (a: Record<string, string>, b: Record<string, string>): boolean => {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => a[k] === b[k]);
};

/**
 * Compare the module files that run (`running`) and the card (`card`) with the plan. Changed bytes of modules that were loaded are reloaded one by one; any other change
 * (a module added or removed, the selection, a service, the port file, a store file) needs a boot: a service is loaded at boot only.
 */
export function cardChange(
  running: PlanDigest | undefined,
  card: PlanDigest | undefined,
  wanted: PlanDigest,
): CardChange {
  if (!running || !card) return { kind: 'boot', reason: 'no record of the card the daemon runs' };
  if (!sameTable(card.services, wanted.services) || card.port !== wanted.port)
    return { kind: 'boot', reason: 'a service or the port file changed' };
  if (!sameTable(card.files, wanted.files)) return { kind: 'boot', reason: 'a store file changed' };
  if (card.selection.join('\n') !== wanted.selection.join('\n'))
    return { kind: 'boot', reason: 'the boot selection changed' };
  const names = Object.keys(wanted.modules);
  if (names.length !== Object.keys(running.modules).length || names.some((n) => !(n in running.modules)))
    return { kind: 'boot', reason: 'the set of modules changed' };
  const changed = names.filter((n) => running.modules[n] !== wanted.modules[n]);
  return changed.length ? { kind: 'modules', paths: changed } : { kind: 'none' };
}

/** What `pack` needs from the world: patchkit, and the manifest of an id. */
export interface PackIo {
  patchkit(args: string[]): Promise<{ stdout: string }>;
  manifest(id: string): ModuleManifest;
}

/** A store entry of `--store`, read. */
export type StoreEntry =
  | { kind: 'module'; id: string; select: boolean }
  | { kind: 'synth'; name: string; bss: number; select: boolean }
  | { kind: 'file'; src: string; dest: string };

export function parseStoreEntry(raw: string): StoreEntry {
  const select = raw.endsWith('*');
  const id = raw.replace(/\*+$/, '');
  if (id.startsWith('file:')) {
    const [src, dest] = id.slice(5).split('=');
    if (!src || !dest) throw new Error(`--store ${raw}: file:SRC=DEST needs both`);
    return { kind: 'file', src, dest };
  }
  if (id.startsWith('synth:')) {
    const [, name, bss] = id.split(':');
    if (!name || !/^\d+$/.test(bss ?? ''))
      throw new Error(`--store ${raw}: synth:NAME:BSS needs a name and a byte count`);
    return { kind: 'synth', name, bss: Math.floor(Number(bss) / 4) * 4, select };
  }
  return { kind: 'module', id, select };
}

const entryOf = (storePath: string, file: string): CardEntry => ({ path: storePath, file, sha: fileSha(file) });

/** Every file below DIR as `<dest>/<relative path>` entries, sorted. */
function filesBelow(src: string, dest: string): CardEntry[] {
  if (!fs.statSync(src).isDirectory()) return [entryOf(dest, src)];
  return fs
    .readdirSync(src, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => {
      const file = path.join((e as { parentPath?: string }).parentPath ?? (e as { path: string }).path, e.name);
      return entryOf(`${dest}/${path.relative(src, file).split(path.sep).join('/')}`, file);
    })
    .sort((a, b) => (a.path < b.path ? -1 : 1));
}

/**
 * Pack what the request puts on the card into DIR: the content modules of the target (selected at boot) and the `--store` entries, the services they need and the
 * store files. `patchkit pack` builds the objects that are stale first.
 */
export async function packCard(
  io: PackIo,
  device: Device,
  o: { cardModules: string[]; store: StoreEntry[]; trace: boolean },
  dir: string,
): Promise<CardPlan> {
  fs.mkdirSync(dir, { recursive: true });
  const plan: CardPlan = { modules: [], services: [], files: [] };
  const wanted: StoreEntry[] = [
    ...o.cardModules.map((id): StoreEntry => ({ kind: 'module', id, select: true })),
    ...o.store,
  ];
  const explicitServices: string[] = [];
  for (const e of wanted) {
    if (e.kind === 'file') {
      plan.files.push(...filesBelow(e.src, e.dest));
      continue;
    }
    let id: string;
    let file: string;
    if (e.kind === 'synth') {
      id = `dev/${e.name}`;
      file = path.join(dir, `${e.name}.dkm`);
      const spec = path.join(dir, `${e.name}.toml`);
      fs.writeFileSync(spec, `name = "${id}"\nbss = ${e.bss}\n`);
      await io.patchkit(['synth-dkm', spec, '--device', device, '-o', file]);
    } else if (io.manifest(e.id).role === 'service') {
      explicitServices.push(e.id);
      continue;
    } else {
      id = e.id;
      file = path.join(dir, `${e.id.split('/').pop()}.dkm`);
      await io.patchkit(['pack', e.id, '--device', device, '-o', file, ...(o.trace ? ['--trace'] : [])]);
    }
    const bytes = fs.readFileSync(file);
    plan.modules.push({ ...entryOf(moduleStorePathOf(id, bytes), file), id, select: e.select });
  }
  // the services of the card: those named, then those the packed modules need
  const packDir = path.join(dir, 'services');
  const { stdout } = await io.patchkit([
    'services',
    '--device',
    device,
    '--pack-dir',
    packDir,
    ...explicitServices.flatMap((id) => ['--module', id]),
    ...plan.modules.map((m) => m.file),
  ]);
  for (const line of stdout.split('\n').filter(Boolean)) {
    const v = JSON.parse(line) as { service: string; file?: string };
    if (!v.file) throw new Error(`patchkit services gave no file for ${v.service}`);
    plan.services.push(entryOf(servicePath(v.service), v.file));
  }
  if (plan.services.length) {
    const port = cardPortFile(device);
    plan.port = entryOf(port.name, port.file);
  }
  return plan;
}

/**
 * The card image of a plan, built once into the card cache under the key of its inputs: the same modules, services and selection give the same card in every
 * worktree, so the daemon's boot snapshot of an earlier run is found.
 */
export function buildDevCard(
  device: Device,
  plan: CardPlan,
  onBuilt?: (log: { stdout: string; stderr: string }) => void,
): Promise<string> {
  const entries = [...plan.modules, ...plan.services, ...(plan.port ? [plan.port] : []), ...plan.files];
  const selection = selectionOf(plan);
  const key = cardKey(device, {
    kind: 'dk-dev',
    entries: entries.map((e) => ({ name: e.path, sha: e.sha })),
    selection,
  });
  return cachedCard(key, (work) =>
    buildBaseImage(device, {
      dir: work,
      name: 'card',
      seed: path.join(work, 'card', 'seed'),
      modules: entries.map((e) => ({ name: e.path, file: e.file })),
      seedSelection: selection,
      onBuilt,
    }),
  );
}
