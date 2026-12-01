// The Transfer logic in TypeScript (the one install engine: the pane, the site and `wb transfer`, tools/devtools/wb_transfer.mjs): the merged list of the built modules in a folder and what the device holds, install (upload, skip the same file hash,
// VERIFY), delete (DELETE, confirmed by LIST) and restart (RESTART, wait for the boot, report what loaded). The events are printed as JSON by `wb transfer`. Written without TS-only runtime syntax so node can import it for the tests.
//
// The app lists its modules from their manifests and compiles the ticked ones when they are installed (library/library.ts `compile`); a built `.dkm` of the library is installed as it is.
import {
  DkError,
  DkSession,
  HEADER_BYTES,
  H_ROLE,
  RUNTIME_SERVICE_NAMES,
  fileHashHex,
  fmtVersion,
  hasCap,
  E_CONTRACT,
  moduleStateText,
  readRuntimeWord,
  storeFree,
  type ModuleState,
  type ModuleStateName,
  type RuntimeWords,
} from '@digi/dk-session';
import { LOAD_STATUS, STATUS } from '@digi/dk-session/gen_proto';
import type { ManifestNeed } from '../library/manifest.ts';
import { KIND_FOLDER, groupOf, modulePath, type Group } from './module-path.ts';
import { systemPackageReads } from '../runtime/system-package.ts';
import type { StoreUsage } from '../target-ops/store.ts';
import { usageOf } from '../target-ops/store.ts';
import { fitsNow, keyWarnings, type Caps, type Needs } from './fit.ts';
import {
  PORT_NAME,
  nameHash,
  planDelete,
  readFw,
  readNeeds,
  readProvides,
  resolveServices,
  serviceFileOf,
  type Need,
  type PortFile,
  type RuntimeIdentity,
  type ServiceFile,
  type ServiceRef,
  type ServiceRefusal,
} from './services.ts';
import type { DkEntry, DkInfoFull, DkModule } from '@digi/dk-session';
import {
  OLDER_RUNTIME_TEXT,
  checkCardFile,
  checkModules,
  needsOfManifest,
  hasHeaderTable,
  serviceRefusalOf,
  type Compatibility,
  type CompatibilityTarget,
} from '../library/compatibility.ts';

/** One row of the list: a built module (`id` set) or a card file that matches none (`id` null). */
export interface TransferRow {
  id: string | null;
  path: string;
  /** The library entry the row came from, when its path differs from the card path (an imported file's own path): what Remove acts on. */
  entry?: string;
  name: string;
  label?: string;
  group: Group;
  test: boolean;
  version: string | null;
  /** The size of the library file; 0 for a source module with no build yet (shown as a dash). */
  file_size: number;
  /** The size of the file on the card, when it is there: the On device list shows it, not the library row's. */
  card_size?: number;
  arena?: number;
  dsp?: number;
  /** What a load of the module takes, inferred from its contents (docs/design/digikit-dkm.md, "Needs are inferred"); `file_size` is its size. */
  needs?: Needs;
  /** The platform modules the module's manifest requires (a source module only): ids the firmware image must carry, shown in the dependency popover. */
  platform_requires?: string[];
  on_card: 'yes' | 'no' | 'other version';
  loaded: boolean;
  /** Why the module is not loaded although the last boot selected it (`moduleStateText`): the boot plan's refusal or the load's failure; set only for such a file. */
  not_loaded?: string;
  /** The module's state at the last boot (REFUSED, FAILED or SKIPPED) when `not_loaded` is set. */
  load_state?: ModuleStateName;
  fits?: boolean | null;
  warnings?: string[];
  known?: boolean;
  /** The library services a module needs, with their state on the card. */
  services?: ServiceRef[];
  /** Hard service needs of the copy on the card, including dependencies of its installed services. */
  card_services?: CardServiceRef[];
  /** For a `.dks` file on the card: the files on the card that hard-need it. */
  needed_by?: string[];
  /** For a `.dkport` on the card built for another firmware than the device runs: that firmware's identity (16 hex digits). Such a file stays on the card but serves no module now. */
  for_firmware?: string;
  /** Why the module cannot install with the services of this workbench and the runtime of the device. */
  service_refusal?: ServiceRefusal;
}

export type CardServiceRef =
  | { label: string; state: 'not on device'; path?: never; version?: never; size?: never }
  | { label: string; state: 'on device'; path: string; version: number; size: number };

export interface TransferView {
  device: string;
  runtime: string;
  free_bytes: number;
  loaded: string[];
  /** CAPACITY of the device (null: it has none): the figures the fit of each module is judged by. */
  capacity?: Caps | null;
  /** The resident core is running without the system package. */
  coreOnly?: boolean;
  modules: TransferRow[];
  card_only: TransferRow[];
  /** The store by kind (modules, services, data, samples, other) with its free space: the storage bar of the page. Absent when the card could not be listed. */
  usage?: StoreUsage;
  /** Keep service files selectable when incomplete card reads prevent automatic service cleanup. */
  incomplete_card_needs?: boolean;
  /** The service refusals of the library modules (also on their rows); set only when the view was built with `InstallDeps`. */
  refusals?: ServiceRefusal[];
}

/** What a service-aware install, view and delete need (`install(..., deps)`): the workbench's `.dks` files and the port files of the firmware versions it knows. */
export interface InstallDeps {
  /** The `.dks` files of the workbench: they go on the card as built, with no firmware bytes in them. */
  services: ServiceFile[];
  /** The port files of the workbench (`ports/<device>-<version>.dkport`). The one whose FW item equals the device's `fw_id` goes on the card with the services; with none, a module that needs a service or the port file is refused (`no-port`). */
  ports: PortFile[];
  runtimeIdentity: (info: DkInfoFull) => RuntimeIdentity;
  /** The name hashes of the services the runtime itself provides (no `.dks` file). */
  runtimeServices: Set<number>;
  /** Infers the needs of a `.dks` (the same reader as `libraryModule`'s `needsOf`); without it a service row has no needs and adds nothing to the fit. */
  needsOf?: (file: Uint8Array) => Needs | null;
}

/**
 * The events of install and delete. `upload`, `skip`, `progress` and `verify` of a service carry `kind: 'service'` (absent: a module); a service-aware
 * install also emits `{ event: 'refuse', refusal }` (a module that fails the service check), a delete emits `{ event: 'delete', path, why?: 'unused-service' }`
 * and `{ event: 'keep', path, by }` (a `.dks` that a module on the card still needs).
 */
export interface TransferEvent {
  event: string;
  /** Of a `refuse` event. */
  refusal?: ServiceRefusal;
  /** Of a `keep` event: the files on the card that need the service. */
  by?: string[];
  [k: string]: unknown;
}
export type Emit = (e: TransferEvent) => void;

/** The fields of a .dkm header (docs/design/digikit-dkm.md) the list shows. */
export interface HeaderInfo {
  name: string;
  version: string;
  group: Group;
  size: number;
}

/** A built module of the library folder: its header fields, its needs (none when the loader would refuse the file), its hash and its bytes. */
export interface LibraryModule extends HeaderInfo {
  needs: Needs | null;
  /** The module id (the header's name: `<author/name>`). */
  id: string;
  label: string;
  test: boolean;
  /** The store path the file is uploaded to: `modules/<kind>/<author>-<name>.dkm` (`modulePath`). */
  path: string;
  /** The library file this module was read from (its scan path), when that is not `path`. */
  entry?: string;
  /** Set when `modulePath` refused the id (too long): the module is listed with this text and not installed. */
  path_error?: string;
  /** `fileHashHex` of the file: what the store's LIST and VERIFY say of it. */
  hash: string;
  file_size: number;
  bytes: Uint8Array;
  /** Whether the target accepts the module (library/compatibility.ts); set when the view is built against a target. */
  compatibility?: Compatibility;
  /** A source module (package or repository folder) that is not compiled yet: its header fields come from its manifest, `bytes` are empty, `hash` is '', `file_size` is the cached build's size or 0. The install compiles it (`TransferLibrary.read`). */
  uncompiled?: { needs: ManifestNeed[]; requires: string[] };
}

const MAGIC = [0x44, 0x4b, 0x4d, 0x46]; // "DKMF"
export { OLDER_RUNTIME_TEXT, hasHeaderTable };

/** The header fields of a .dkm (its first 0xa0 bytes, or the whole file for the group); null when the bytes are not one. A port file (role 2) is not a module or a service: null. */
export function headerInfo(h: Uint8Array): HeaderInfo | null {
  if (h.length < HEADER_BYTES || MAGIC.some((b, i) => h[i] !== b)) return null;
  const v = new DataView(h.buffer, h.byteOffset, h.length);
  if (v.getUint32(H_ROLE) === 2) return null;
  return {
    name: new TextDecoder().decode(h.subarray(0x40, 0x60)).split('\0')[0]!,
    version: fmtVersion(v.getUint32(0x34)),
    group: groupOf(h),
    size: v.getUint32(8),
  };
}

/** The path a module had before the kind folders: `modules/<last part of the id>.dkm`. */
export const flatModulePath = (id: string): string => `modules/${id.split('/').pop()}.dkm`;

/** A `LibraryModule` from the bytes of a built .dkm; null when they are not one. `needsOf` infers the needs from the whole file (`DkNeeds.of`, dkneeds.ts:
 * patchkit.wasm); without it the module has none and no fit verdict. */
export async function libraryModule(
  bytes: Uint8Array,
  needsOf?: (file: Uint8Array) => Needs | null,
): Promise<LibraryModule | null> {
  const h = headerInfo(bytes);
  if (!h) return null;
  let path: string;
  let path_error: string | undefined;
  try {
    path = modulePath(h.name, h.group);
  } catch (e) {
    if (!(e instanceof DkError)) throw e;
    path = `modules/${KIND_FOLDER[h.group === 'Services' ? 'Tools' : h.group]}/${h.name.replace(/\//g, '-')}.dkm`;
    path_error = e.message;
  }
  return {
    ...h,
    needs: needsOf?.(bytes) ?? null,
    id: h.name,
    label: h.name.split('/').pop() ?? h.name,
    test: h.name.startsWith('test/'),
    path,
    ...(path_error ? { path_error } : {}),
    hash: fileHashHex(bytes),
    file_size: bytes.length,
    bytes,
  };
}

/** The row of a source module that is not compiled yet: the fields its manifest gives, no bytes. The install compiles it for the device. */
export function uncompiledModule(u: {
  id: string;
  version: string;
  group: Group;
  needs: ManifestNeed[];
  /** The platform modules the manifest requires (`ModuleManifest.requires`). */
  requires: string[];
  /** The size of the cached build, 0 when there is none. */
  size?: number;
}): LibraryModule {
  let path: string;
  let path_error: string | undefined;
  try {
    path = modulePath(u.id, u.group);
  } catch (e) {
    if (!(e instanceof DkError)) throw e;
    path = `modules/${KIND_FOLDER[u.group === 'Services' ? 'Tools' : u.group]}/${u.id.replace(/\//g, '-')}.dkm`;
    path_error = e.message;
  }
  return {
    name: u.id,
    version: u.version,
    group: u.group,
    size: 0,
    needs: null,
    id: u.id,
    label: u.id.split('/').pop() ?? u.id,
    test: u.id.startsWith('test/'),
    path,
    ...(path_error ? { path_error } : {}),
    hash: '',
    file_size: u.size ?? 0,
    bytes: new Uint8Array(0),
    uncompiled: { needs: u.needs, requires: u.requires },
  };
}

export const GROUP_ORDER: Group[] = ['Machines', 'Effects', 'Filters', 'LFO shapes', 'Tools', 'Services'];

/**
 * What would not fit on the target (CAPACITY): `[]` when it fits next to what is loaded now (the fit rule, fit.ts), else one line that says what is
 * short and whether the module fits the device when the loaded ones are left out (the next boot loads the selection into an empty runtime).
 * Only a warning: the device refuses a load that does not fit.
 */
export function fitWarnings(row: { loaded: boolean; needs?: Needs }, cap: Caps | null): string[] {
  if (!cap || row.loaded || !row.needs) return [];
  const now = fitsNow(row.needs, cap);
  if (!now) return [];
  const alone = fitsNow(row.needs, cap, true) === null;
  return [
    `${now.describe_by}${alone ? '; fits when the modules loaded now are not selected' : '; more than this device has'}`,
  ];
}

/** What the list shows of services: the workbench's `.dks` files, and the facts read from the card files. */
export interface ServiceView {
  services: { file: ServiceFile; needs?: Needs | null }[];
  /** The needs of each `.dkm` and `.dks` on the card, by path. */
  card: { path: string; needs: Need[] }[];
  /** The provided service name hash of each `.dks` on the card, by path. */
  provides: Record<string, number>;
  /** The firmware identity (FW item) of each `.dkport` on the card, by path, and the firmware the device runs (null when it reports none). */
  portFw?: Record<string, string>;
  deviceFw?: string | null;
  runtimeServices?: ReadonlySet<number>;
}

/** A port file on the card whose FW item is not the firmware the device runs: allowed side by side, but no provider of the current need. */
const isForOtherFirmware = (sv: ServiceView, path: string): boolean =>
  path.endsWith(PORT_EXT) && sv.portFw?.[path] !== undefined && sv.portFw[path] !== sv.deviceFw;

/** The other files on the card that hard-need the service in the `.dks` file at `path`. */
function neededBy(sv: ServiceView, path: string): string[] {
  const hash = sv.provides[path];
  return sv.card.filter((c) => c.path !== path && c.needs.some((n) => n.hard && n.hash32 === hash)).map((c) => c.path);
}

/** The services a module needs (hard needs, and the hard needs of those services), dependencies first, among the workbench's files. */
function serviceRefs(
  m: LibraryModule,
  sv: ServiceView,
  card: Map<string, { size: number; hash: string }>,
): ServiceRef[] {
  const byHash = new Map(sv.services.map((x) => [x.file.hash32, x]));
  const out: ServiceRef[] = [];
  const seen = new Set<number>();
  const visit = (needs: Need[]): void => {
    for (const n of needs) {
      const x = n.hard ? byHash.get(n.hash32) : undefined;
      if (!x || seen.has(n.hash32)) continue;
      seen.add(n.hash32);
      visit(x.file.needs);
      const there = card.get(servicePath(x.file.stem));
      out.push({
        stem: x.file.stem,
        label: x.file.label,
        version: x.file.version,
        state: !there
          ? 'not on device'
          : there.size === x.file.file_size && there.hash === x.file.hash
            ? 'on device'
            : 'differs',
        size: x.file.file_size,
        ...(x.needs ? { needs: x.needs } : {}),
      });
    }
  };
  visit(readNeeds(m.bytes));
  return out;
}

/** Resolve a card module's needs against the card index. Library files only supply labels for missing services. */
function cardServiceRefs(
  needs: Need[],
  needsByPath: Map<string, Need[]>,
  providers: ReadonlyMap<number, Extract<CardServiceRef, { state: 'on device' }>>,
  library: Map<number, string>,
  runtime: ReadonlySet<number>,
): CardServiceRef[] {
  const out: CardServiceRef[] = [];
  const seen = new Set([nameHash(PORT_NAME), ...runtime]);
  const visit = (ns: Need[]) => {
    for (const n of ns) {
      if (!n.hard || seen.has(n.hash32)) continue;
      seen.add(n.hash32);
      const file = providers.get(n.hash32);
      if (file) visit(needsByPath.get(file.path) ?? []);
      out.push(
        file ?? {
          label: library.get(n.hash32) ?? `Service 0x${n.hash32.toString(16).padStart(8, '0')}`,
          state: 'not on device',
        },
      );
    }
  };
  visit(needs);
  return out;
}

/** The list from its parts: the library, the card's LIST, the names MODULES reports loaded, CAPACITY (or null), and the header bytes of the card files.
 * With `sv` the library and card copies each list their services, and provider rows say which files need them. */
export function mergeView(
  library: LibraryModule[],
  card: { path: string; size: number; hash: string }[],
  loaded: string[],
  cap: Caps | null,
  headers: Record<string, Uint8Array | null>,
  states: ModuleState[] = [],
  sv?: ServiceView,
  /** The runtime word of the device (INFO): with a card header it makes the text of an E_CONTRACT refusal name both versions. */
  deviceRuntime?: number,
): Pick<TransferView, 'modules' | 'card_only'> {
  /** The refusal or load failure of the file at `path` (the runtime keeps the file name, 27 characters at most). */
  const whyNot = (path: string, isLoaded: boolean): { not_loaded?: string; load_state?: ModuleStateName } => {
    const base = (path.split('/').pop() ?? path).slice(0, 27);
    const f = isLoaded ? undefined : states.find((x) => x.name === base);
    const head = headers[path];
    const built = head && readRuntimeWord(head);
    const words = deviceRuntime !== undefined && built ? { built: built.version, device: deviceRuntime } : undefined;
    const text = f && moduleStateText(f, words);
    return f && text ? { not_loaded: text, load_state: f.state } : {};
  };
  const onCard = new Map(card.map((c) => [c.path, c]));
  const needsByPath = new Map(sv?.card.map((file) => [file.path, file.needs]));
  const providers = new Map<number, Extract<CardServiceRef, { state: 'on device' }>>();
  for (const c of card) {
    if (!c.path.endsWith(SERVICE_EXT)) continue;
    const bytes = headers[c.path];
    const stem = leafName(c.path);
    if (!stem || c.path !== servicePath(stem)) continue;
    const service = bytes && serviceFileOf(stem, bytes, c.hash);
    if (!service || service.hash32 !== nameHash(stem) || providers.has(service.hash32)) continue;
    providers.set(service.hash32, {
      label: service.label,
      state: 'on device',
      path: c.path,
      version: service.version,
      size: c.size,
    });
  }
  const libraryLabels = new Map(sv?.services.map(({ file }) => [file.hash32, file.label]));
  const runtime = new Set([...RUNTIME_SERVICE_NAMES.map(nameHash), ...(sv?.runtimeServices ?? [])]);
  const cardServices = (path: string) => {
    const needs = path.endsWith('.dkm') ? needsByPath.get(path) : undefined;
    if (!needs?.length) return {};
    const refs = cardServiceRefs(needs, needsByPath, providers, libraryLabels, runtime);
    return refs.length ? { card_services: refs } : {};
  };
  const seen = new Set<string>();
  const modules: TransferRow[] = library.map((m) => {
    const have = onCard.get(m.path);
    seen.add(m.path);
    const row: TransferRow = {
      id: m.id,
      path: m.path,
      ...(m.entry ? { entry: m.entry } : {}),
      name: m.name,
      label: m.label,
      group: m.group,
      test: m.test,
      version: m.version,
      file_size: m.file_size,
      ...(have ? { card_size: have.size } : {}),
      arena: m.needs?.ARENA,
      dsp: m.needs?.DSP_AREA,
      needs: m.needs ?? undefined,
      on_card: !have
        ? 'no'
        : m.uncompiled || (have.size === m.file_size && have.hash === m.hash)
          ? 'yes'
          : 'other version',
      loaded: loaded.includes(m.name),
      ...whyNot(m.path, loaded.includes(m.name)),
      ...cardServices(m.path),
      ...(m.uncompiled?.requires.length ? { platform_requires: m.uncompiled.requires } : {}),
    };
    const refusal = serviceRefusalOf(m.compatibility);
    if (refusal) row.service_refusal = refusal;
    row.warnings = [...(m.path_error ? [m.path_error] : []), ...fitWarnings(row, cap)];
    row.fits = cap === null ? null : row.warnings.length === 0;
    if (sv) {
      const refs = serviceRefs(m, sv, onCard);
      if (refs.length) row.services = refs;
    }
    return row;
  });
  modules.sort(
    (a, b) =>
      GROUP_ORDER.indexOf(a.group) - GROUP_ORDER.indexOf(b.group) ||
      Number(a.test) - Number(b.test) ||
      (a.id ?? '').localeCompare(b.id ?? ''),
  );
  const card_only: TransferRow[] = [];
  for (const c of card) {
    if (seen.has(c.path)) continue;
    const h = headerInfo(headers[c.path] ?? new Uint8Array());
    card_only.push({
      id: null,
      path: c.path,
      name: h?.name || (c.path.split('/').pop() ?? c.path),
      group: h?.group ?? 'Tools',
      known: h !== null,
      version: h?.version ?? null,
      file_size: c.size,
      test: false,
      on_card: 'yes',
      loaded: h ? loaded.includes(h.name) : false,
      ...whyNot(c.path, h ? loaded.includes(h.name) : false),
      ...cardServices(c.path),
      // a file without the header table of this runtime was built for an older one
      ...(h && checkCardFile(headers[c.path]!).kind === 'refused' ? { warnings: [OLDER_RUNTIME_TEXT] } : {}),
      ...(sv && isForOtherFirmware(sv, c.path)
        ? { for_firmware: sv.portFw![c.path]! }
        : sv && isProvider(c.path) && sv.provides[c.path] !== undefined
          ? { needed_by: neededBy(sv, c.path) }
          : {}),
    });
  }
  return { modules, card_only };
}

/** The runtime must answer with the upload protocol of runtime 4 (SELECT, RESTART) and write the card. */
export function requireRuntime(info: DkInfoFull): void {
  if (info.runtime < 4)
    throw new DkError({
      error: `the device runs runtime ${fmtVersion(info.runtime)}; Transfer needs 0.0.4 or newer (flash a runtime image)`,
      kind: 'request',
    });
  if (info.card_read_only)
    throw new DkError({
      error:
        "the card's store area is not ours and not blank: the runtime writes nothing there (ABOUT shows CARD READ-ONLY)",
      kind: 'request',
    });
}

/** The store folder of the modules; a store of version 3 also has `samples/` (and the Samples mode lists that one). */
export const MODULES_FOLDER = 'modules/';

/** The module files of the store (the entries under `modules/`): by prefix when the runtime has FOLDERS, else all entries, filtered here; `all` is a listing the caller already has (one LIST per read). */
export async function listModules(s: DkSession, info: DkInfoFull, all?: DkEntry[]): Promise<DkEntry[]> {
  if (all) return all.filter((e) => e.path.startsWith(MODULES_FOLDER));
  if (hasCap(info, 'FOLDERS')) return s.list(MODULES_FOLDER);
  return (await s.list()).filter((e) => e.path.startsWith(MODULES_FOLDER));
}

/** What `migrateModuleFolders` did and could not do. */
export interface Migration {
  /** The files renamed (old path, new path). */
  moved: [string, string][];
  /** Files whose new path holds another file: nothing was changed for them. */
  conflicts: { id: string; path: string; to: string }[];
}

/**
 * Puts each module file of the store at its module path (docs/design/taxonomy.md, "Card layout"): the old flat layout `modules/<name>.dkm`, a file in the folder of another kind
 * (the module's kind changed), or a module a caller wants elsewhere (`want`: module id to store path). `install` runs it first; a view only reads, so a card in the old layout shows
 * its files as card-only rows until the first install. The module is identified by the id in the file's header, read from the card, never by its file name.
 * A file moves with RENAME (the data and its hash stay). When the new path holds a file with the same hash the old one is deleted; when it holds another file nothing changes
 * and the pair is reported in `conflicts` (and a `conflict` event).
 *
 * The selection record is not readable. It is written again from the file names of the last boot (LOADS, else MODULES: what the boot selected, in its order) when a moved
 * file is in it, or when a name of it is only known by the old flat file name of a module (an earlier run moved the files and stopped before it wrote the selection).
 * A selection the menu changed after the boot is therefore not touched by a run that moves nothing. A name that matches no file is reported (a `stale-selection` event).
 * A failed RENAME, DELETE or SELECT is thrown. A device without RENAME or READ is left as it is.
 */
export async function migrateModuleFolders(
  s: DkSession,
  info: DkInfoFull,
  emit: Emit = () => {},
  want: ReadonlyMap<string, string> = new Map(),
): Promise<Migration> {
  const result: Migration = { moved: [], conflicts: [] };
  if (!hasCap(info, 'RENAME') || !hasCap(info, 'READ')) return result;
  const before = await listModules(s, info);
  const files = before.filter((e) => /^modules\/([^/]+\/)?[^/]+\.dkm$/.test(e.path));
  // the module of each file, by its header
  const ids = new Map<string, { id: string; group: Group }>();
  for (const e of files) {
    const h = await headerWithKeys(s, e.path).catch((err) => {
      if (err instanceof DkError && err.kind === 'device') return null;
      throw err;
    });
    const head = h && headerInfo(h);
    if (head) ids.set(e.path, { id: head.name, group: head.group });
  }
  const at = new Map(before.map((e) => [e.path, e]));
  const moved = new Set<string>();
  for (const e of files) {
    const m = ids.get(e.path);
    if (!m) continue;
    let to: string;
    try {
      to = want.get(m.id) ?? modulePath(m.id, m.group);
    } catch (err) {
      if (err instanceof DkError && err.kind === 'request') continue; // an id too long for the layout stays where it is
      throw err;
    }
    if (to === e.path) continue;
    const there = at.get(to);
    if (there) {
      if (there.hash === e.hash && there.size === e.size) {
        emit({ event: 'delete', path: e.path, why: 'duplicate' });
        await s.delete(e.path);
        at.delete(e.path);
        moved.add(e.path);
        result.moved.push([e.path, to]);
      } else {
        emit({ event: 'conflict', id: m.id, path: e.path, to });
        result.conflicts.push({ id: m.id, path: e.path, to });
      }
      continue;
    }
    emit({ event: 'rename', path: e.path, to });
    await s.rename(e.path, to);
    at.delete(e.path);
    at.set(to, { ...e, path: to });
    moved.add(e.path);
    result.moved.push([e.path, to]);
  }
  // the selection, rebuilt from the last boot's names at the current paths
  const names = hasCap(info, 'LOADS')
    ? (await s.loadStates()).map((m) => m.name)
    : hasCap(info, 'MODULES')
      ? (await s.modules()).map((m) => m.name)
      : [];
  if (names.length === 0) return result;
  const leaf = (p: string): string => (p.split('/').pop() ?? p).slice(0, 27);
  const current = [...at.keys()].filter((p) => /^modules\/([^/]+\/)?[^/]+\.dkm$/.test(p));
  const byLeaf = new Map(current.map((p) => [leaf(p), p]));
  const where = new Map<string, string>(); // module id: current path
  for (const [old, m] of ids) where.set(m.id, result.moved.find(([from]) => from === old)?.[1] ?? old);
  const byOldLeaf = new Map([...where].map(([id, p]) => [leaf(flatModulePath(id)), p]));
  const selection: string[] = [];
  const stale: string[] = [];
  let rewrite = false;
  for (const n of names) {
    const direct = where.get(n) ?? byLeaf.get(n.slice(0, 27));
    const old = byOldLeaf.get(n.slice(0, 27));
    const path = direct ?? old;
    if (path === undefined) stale.push(n);
    else selection.push(path);
    if (direct === undefined && old !== undefined) rewrite = true;
    if (path !== undefined && result.moved.some(([, to]) => to === path)) rewrite = true;
  }
  if (!rewrite) return result;
  if (stale.length) emit({ event: 'stale-selection', names: stale });
  if (selection.length) {
    emit({ event: 'select', paths: selection });
    await s.select(selection);
  }
  return result;
}

/** What to tell a person about files `migrateModuleFolders` could not move. */
export const conflictText = (conflicts: Migration['conflicts']): string =>
  conflicts
    .map(
      (c) =>
        `${c.id}: ${c.path} should be ${c.to}, which holds another file; nothing was uploaded for it (delete one of the two)`,
    )
    .join('; ');

/** The store folder of the services and their file extension. */
export const SERVICES_FOLDER = 'services/';
export const SERVICE_EXT = '.dks';

/** The store path of a service: `services/<stem>.dks`. */
export const servicePath = (stem: string): string => `${SERVICES_FOLDER}${stem}${SERVICE_EXT}`;

/** The service files of the store (the entries under `services/`): by prefix when the runtime has FOLDERS, else all entries, filtered here; `all` is a listing the caller already has (one LIST per read). */
export async function listServices(s: DkSession, info: DkInfoFull, all?: DkEntry[]): Promise<DkEntry[]> {
  if (all) return all.filter((e) => e.path.startsWith(SERVICES_FOLDER));
  if (hasCap(info, 'FOLDERS')) return s.list(SERVICES_FOLDER);
  return (await s.list()).filter((e) => e.path.startsWith(SERVICES_FOLDER));
}

/** The store folder of the port files and their file extension. */
export const PORTS_FOLDER = 'ports/';
export const PORT_EXT = '.dkport';

/** The store path of a port file: `ports/<stem>.dkport` (`<stem>` is `<device>-<version>`). */
export const portPath = (stem: string): string => `${PORTS_FOLDER}${stem}${PORT_EXT}`;

/** The port files of the store (the entries under `ports/`): by prefix when the runtime has FOLDERS, else all entries, filtered here; `all` is a listing the caller already has (one LIST per read). */
export async function listPorts(s: DkSession, info: DkInfoFull, all?: DkEntry[]): Promise<DkEntry[]> {
  if (all) return all.filter((e) => e.path.startsWith(PORTS_FOLDER));
  if (hasCap(info, 'FOLDERS')) return s.list(PORTS_FOLDER);
  return (await s.list()).filter((e) => e.path.startsWith(PORTS_FOLDER));
}

/** The files of the store that provide something other files need: the service files and the port files. */
const isProvider = (path: string): boolean => path.endsWith(SERVICE_EXT) || path.endsWith(PORT_EXT);

/** The store folder of a module's own files (sdk/include/dk/platform/data.h): `data/<module id>/`. */
export const moduleFilesFolder = (moduleId: string): string => `data/${moduleId}/`;

/** The module chooser keeps a file name in 48 bytes, NUL included (modules/tool/tools/bootscreen/src/module.c, NAME_MAX_BYTES). */
export const MODULE_FILE_NAME_LIMIT = 48;

/**
 * The store path of a file of a module: `data/<module id>/<name>`. The rule of `dk_data_path` (sdk/include/dk/platform/data.h): `name` is not empty
 * and holds neither '/' nor "..". Throws otherwise.
 */
export function moduleFilePath(moduleId: string, name: string): string {
  if (name.length >= MODULE_FILE_NAME_LIMIT)
    throw new DkError({
      error: `"${name}" is ${name.length} characters; a module file name must be shorter than ${MODULE_FILE_NAME_LIMIT}`,
      kind: 'request',
    });
  if (!name || name.includes('/') || name.includes('..'))
    throw new DkError({ error: `"${name}" is not a name for a module file (empty, '/' or '..')`, kind: 'request' });
  return `${moduleFilesFolder(moduleId)}${name}`;
}

/** The files of a module under `data/<module id>/`: by prefix when the runtime has FOLDERS, else all entries, filtered here; `all` is a listing the caller already has (one LIST per read). */
export async function listModuleFiles(s: DkSession, moduleId: string): Promise<DkEntry[]> {
  const folder = moduleFilesFolder(moduleId);
  const info = await s.info();
  requireRuntime(info);
  const all = hasCap(info, 'FOLDERS') ? await s.list(folder) : await s.list();
  return all.filter((e) => e.path.startsWith(folder) && e.path.length > folder.length);
}

/** Upload one file of a module and VERIFY it against the bytes sent (a mismatch is an error). */
export async function putModuleFile(
  s: DkSession,
  moduleId: string,
  name: string,
  bytes: Uint8Array,
  progress: (sent: number, total: number) => void = () => {},
  beforeWrite?: () => void,
): Promise<void> {
  const path = moduleFilePath(moduleId, name);
  requireRuntime(await s.info());
  beforeWrite?.();
  await s.put(path, bytes, progress);
  if (!(await s.verifyFile(path, bytes)))
    throw new DkError({
      error: `${path}: the device reads back other bytes: the card did not keep the file`,
      kind: 'verify',
    });
}

/** DELETE one file of a module. */
export async function removeModuleFile(
  s: DkSession,
  moduleId: string,
  name: string,
  beforeWrite?: () => void,
): Promise<void> {
  const path = moduleFilePath(moduleId, name);
  requireRuntime(await s.info());
  beforeWrite?.();
  await s.delete(path);
}

/** The whole file at `path` of the store, read in pieces of READ (runtime 0.2.4, capability READ). */
export async function readStoreFile(s: DkSession, path: string, piece = 768): Promise<Uint8Array> {
  const first = await s.read(path, 0, piece);
  const out = new Uint8Array(first.size);
  out.set(first.bytes.subarray(0, first.size));
  let at = first.bytes.length;
  while (at < first.size) {
    const part = await s.read(path, at, Math.min(piece, first.size - at));
    if (part.bytes.length === 0) throw new DkError({ error: `${path}: short read at ${at}`, kind: 'protocol' });
    out.set(part.bytes, at);
    at += part.bytes.length;
  }
  return out;
}

/**
 * The needs of each `.dkm` and `.dks` on the card and the service each `.dks` provides, read from the header and header table of the files (READ).
 * A library module with the same size and hash is read from the library. `known` holds header buffers already read.
 */
async function cardFacts(
  s: DkSession,
  card: DkEntry[],
  library: LibraryModule[],
  known: Record<string, Uint8Array | null> = {},
): Promise<{
  needs: { path: string; needs: Need[] }[];
  provides: Record<string, number>;
  portFw: Record<string, string>;
  unread: number;
}> {
  const mine = new Map(library.map((m) => [m.path, m]));
  const needs: { path: string; needs: Need[] }[] = [];
  const provides: Record<string, number> = {};
  const portFw: Record<string, string> = {};
  let unread = 0;
  for (const c of card) {
    const isService = isProvider(c.path);
    if (!isService && !c.path.endsWith('.dkm')) continue;
    const m = mine.get(c.path);
    let bytes: Uint8Array | null | undefined =
      m && m.file_size === c.size && m.hash === c.hash ? m.bytes : known[c.path];
    if (bytes === undefined)
      bytes = await headerWithKeys(s, c.path).catch((e) => {
        if (e instanceof DkError && e.kind === 'device') return null;
        throw e;
      });
    if (!bytes) {
      unread++;
      continue;
    }
    needs.push({ path: c.path, needs: readNeeds(bytes) });
    const p = isService ? readProvides(bytes) : null;
    if (p) provides[c.path] = p.hash32;
    if (c.path.endsWith(PORT_EXT)) {
      const fw = readFw(bytes);
      if (fw) portFw[c.path] = fw;
    }
  }
  return { needs, provides, portFw, unread };
}

export async function readLoadedModules(
  s: DkSession,
  info: DkInfoFull,
  pkg = systemPackageReads(info),
): Promise<DkModule[]> {
  const modules = (await pkg.command('MODULES', () => s.modules())) ?? [];
  if (hasCap(info, 'MODULE_UI')) return modules;
  return modules.map(({ uiInstance: _reserved, ...module }) => module);
}

/** The merged view for the device behind `s`. READ supplies installed dependency data. With `deps` the library rows list the services they need and any install refusal. */
export async function buildView(
  s: DkSession,
  library: LibraryModule[],
  deps?: InstallDeps,
  options: {
    info?: DkInfoFull;
    readLoaded?: typeof readLoadedModules;
    showModules?: (view: TransferView) => void;
  } = {},
): Promise<TransferView> {
  const info = options.info ?? (await s.info());
  requireRuntime(info);
  // one LIST of the whole store per read: the folders and the usage are cut from it
  const everything = await s.list();
  const modules = await listModules(s, info, everything);
  const pkg = systemPackageReads(info);
  const readLoaded = options.readLoaded ?? readLoadedModules;
  let loaded = (await readLoaded(s, info, pkg)).map((m) => m.name);
  const identity = { device: info.port, runtime: fmtVersion(info.runtime) };
  options.showModules?.({
    ...identity,
    loaded,
    free_bytes: storeFree(info, null).free,
    capacity: null,
    ...(pkg.coreOnly ? { coreOnly: true } : {}),
    ...mergeView(library, modules, loaded, null, {}),
  });
  const card = [...modules, ...(await listServices(s, info, everything)), ...(await listPorts(s, info, everything))];
  const capacity = await pkg.command('CAPACITY', () => s.capacity());
  const states = (await pkg.command('LOADS', () => s.loadStates())) ?? [];
  const cap = pkg.coreOnly ? null : (capacity ?? null);
  // If the package disappeared after MODULES, clear the inventory without sending another package command.
  if (pkg.coreOnly && loaded.length > 0) {
    await readLoaded(s, info, pkg);
    loaded = [];
  }
  const mine = new Set(library.map((m) => m.path));
  const headers: Record<string, Uint8Array | null> = {};
  if (hasCap(info, 'READ')) {
    for (const c of card) {
      if (mine.has(c.path)) continue;
      headers[c.path] = await headerWithKeys(s, c.path).catch((e) => {
        if (e instanceof DkError && e.kind === 'device') return null;
        throw e;
      });
    }
  }
  let sv: ServiceView | undefined;
  let incompleteCardNeeds = false;
  let refused: ServiceRefusal[] = [];
  if (deps || hasCap(info, 'READ')) {
    const files: ServiceView['services'] = (deps?.services ?? []).map((file) => ({
      file,
      needs: deps?.needsOf?.(file.bytes),
    }));
    const facts = hasCap(info, 'READ')
      ? await cardFacts(s, card, library, headers)
      : { needs: [], provides: {}, portFw: {}, unread: 0 };
    incompleteCardNeeds = facts.unread > 0;
    sv = {
      services: files,
      card: facts.needs,
      provides: facts.provides,
      portFw: facts.portFw,
      deviceFw: deps ? deps.runtimeIdentity(info).fw : info.fw_id,
      runtimeServices: deps?.runtimeServices,
    };
  }
  // the model decides what each library module may do on this target (library/compatibility.ts)
  let checked = library;
  if (deps) {
    const target: CompatibilityTarget = {
      identity: deps.runtimeIdentity(info),
      services: deps.services,
      ports: deps.ports,
      runtimeServices: deps.runtimeServices,
    };
    const compat = checkModules(
      library.map((m) =>
        m.uncompiled ? { id: m.id, needs: needsOfManifest(m.uncompiled.needs) } : { id: m.id, bytes: m.bytes },
      ),
      target,
    );
    checked = library.map((m) => ({ ...m, compatibility: compat.get(m.id) }));
    refused = checked.flatMap((m) => serviceRefusalOf(m.compatibility) ?? []);
  }
  const merged = mergeView(checked, card, loaded, cap, headers, states, sv, info.runtime);
  const usage = usageOf(everything, storeFree(info, cap));
  return {
    ...identity,
    loaded,
    free_bytes: storeFree(info, cap).free,
    capacity: cap,
    usage,
    ...(pkg.coreOnly ? { coreOnly: true } : {}),
    ...merged,
    ...(incompleteCardNeeds ? { incomplete_card_needs: true } : {}),
    ...(deps ? { refusals: refused } : {}),
  };
}

/** The header of a store file and its keys table (header 0x90/0x94) at their offsets in a buffer, which `groupOf` reads; the rest is zero. */
async function headerWithKeys(s: DkSession, path: string): Promise<Uint8Array> {
  const h = await s.header(path);
  if (h.length < HEADER_BYTES) return h;
  const v = new DataView(h.buffer, h.byteOffset, h.length);
  const off = v.getUint32(0x90);
  const size = v.getUint32(0x94);
  if (size < 8 || size > 4096 || off < HEADER_BYTES) return h;
  const t = (await s.read(path, off, size)).bytes;
  const out = new Uint8Array(off + t.length);
  out.set(h);
  out.set(t, off);
  return out;
}

/** The most `progress` events one file's upload emits, plus the one at 100 %. */
export const PROGRESS_EVENTS = 10;

/** The progress callback of one file's upload: emits `progress` when a tenth of the file went since the last event, and at 100 %. */
export function uploadProgress(
  emit: Emit,
  id: string,
  total: number,
  kind?: 'service',
): (sent: number, size: number) => void {
  let last = 0;
  const step = Math.max(1, Math.floor(total / PROGRESS_EVENTS));
  return (sent, size) => {
    if (sent >= size || sent - last >= step) {
      last = sent;
      emit({ event: 'progress', id, sent, bytes: size, ...(kind ? { kind } : {}) });
    }
  };
}

/**
 * Before the upload, one `{ event: 'keys', id, text }` for each key rule a module of `ids` breaks (`keyWarnings`, fit.ts: the Rust rules of `pk_keys_check`): a key twice, a key that a module
 * of the device's selection has (`selected`: file names; modules that are only on the card are not loaded together), a key the version on the card has and the new file lacks (that version is
 * read from the card, only when its hash differs from the new file's). Only a warning: the device refuses the module itself, at the
 * next boot or at a reload. A read that fails gives no warning for that file.
 */
async function warnAboutKeys(
  s: DkSession,
  ids: string[],
  by: Map<string, LibraryModule>,
  library: LibraryModule[],
  have: Map<string, { path: string; size: number; hash: string }>,
  selected: Set<string>,
  emit: Emit,
): Promise<void> {
  for (const id of ids) {
    const m = by.get(id)!;
    const others = library
      .filter(
        (o) =>
          o.path !== m.path &&
          selected.has(o.path.split('/').pop()!.slice(0, 27)) &&
          have.get(o.path)?.hash === o.hash &&
          have.get(o.path)?.size === o.file_size,
      )
      .map((o) => ({ name: o.label, bytes: o.bytes }));
    const there = have.get(m.path);
    let old: Uint8Array | undefined;
    if (there && !(there.size === m.file_size && there.hash === m.hash)) {
      try {
        old = await readStoreFile(s, m.path);
      } catch {
        old = undefined;
      }
    }
    for (const text of keyWarnings(m.label, m.bytes, others, old)) emit({ event: 'keys', id, text });
  }
}

/**
 * For each of `ids`, in order: upload unless the card has the same file hash (a `skip` event), then VERIFY (the device hashes the file from a
 * fresh read of the card; a mismatch is an error). Nothing else: the device's selection is not touched.
 *
 * With `deps` the install is service-aware: (1) each module's NEEDS are checked against the workbench's services, the port file of the device's firmware and
 * the runtime; a module that fails is named in a `refuse` event and left out, the others go on (when none is left, only the refusals are emitted); (2) the port
 * file whose FW item equals the device's `fw_id` is uploaded to `ports/<stem>.dkport` and each needed service as built to `services/<stem>.dks` (the same bytes on
 * the card are skipped) and verified, before any module is uploaded; (3) the modules as without `deps`; (4) a `.dks` or `.dkport` on the card that no `.dkm` on the
 * card hard-needs any more is deleted.
 */
export async function install(
  s: DkSession,
  ids: string[],
  library: LibraryModule[],
  emit: Emit = () => {},
  deps?: InstallDeps,
): Promise<{
  uploaded: string[];
  onCard: string[];
  selected: string[];
  restarted: false;
  refused?: ServiceRefusal[];
}> {
  const info = await s.info();
  requireRuntime(info);
  const by = new Map(library.map((m) => [m.id, m]));
  const missing = ids.filter((i) => !by.has(i));
  if (missing.length)
    throw new DkError({
      error: `not a run-time module that packs for this device: ${missing.join(', ')}`,
      kind: 'request',
    });
  const longId = ids.map((i) => by.get(i)!).find((m) => m.path_error);
  if (longId) throw new DkError({ error: longId.path_error!, kind: 'request' });
  // the files of the card to their module paths first (the layout, a changed kind): no second copy of a module is uploaded
  const { conflicts } = await migrateModuleFolders(s, info, emit, new Map(ids.map((i) => [i, by.get(i)!.path])));
  if (conflicts.length) {
    const bad = new Set(conflicts.map((c) => c.id));
    ids = ids.filter((id) => !bad.has(id));
    if (ids.length === 0) throw new DkError({ error: conflictText(conflicts), kind: 'request' });
  }
  const canVerify = hasCap(info, 'VERIFY');
  let order: ServiceFile[] = [];
  let port: PortFile | null = null;
  let refused: ServiceRefusal[] = [];
  if (deps) {
    const plan = resolveServices(
      ids.map((id) => ({ id, needs: readNeeds(by.get(id)!.bytes) })),
      deps.services,
      deps.runtimeIdentity(info),
      deps.runtimeServices,
      deps.ports,
    );
    refused = plan.refused;
    for (const refusal of refused) emit({ event: 'refuse', refusal });
    const bad = new Set(refused.map((r) => r.module));
    ids = ids.filter((id) => !bad.has(id));
    if (ids.length === 0) return { uploaded: [], onCard: [], selected: [], restarted: false, refused };
    order = plan.order;
    port = plan.port;
  }
  emit({ event: 'start', device: info.port, modules: ids });
  if (deps && (order.length || port)) {
    // the port file first: the services resolve their firmware names from it, and a refusal at the check above has uploaded nothing
    const files: { id: string; path: string; bytes: Uint8Array }[] = [
      ...(port ? [{ id: port.stem, path: port.path, bytes: port.bytes }] : []),
      ...order.map((f) => ({ id: f.stem, path: servicePath(f.stem), bytes: f.bytes })),
    ];
    const onCard = new Map([...(await listServices(s, info)), ...(await listPorts(s, info))].map((c) => [c.path, c]));
    for (const f of files) {
      const hash = fileHashHex(f.bytes);
      emit({ event: 'upload', id: f.id, kind: 'service', path: f.path, bytes: f.bytes.length });
      const there = onCard.get(f.path);
      if (there && there.size === f.bytes.length && there.hash === hash) {
        emit({ event: 'skip', id: f.id, kind: 'service', reason: 'same hash on the card' });
      } else {
        await s.put(f.path, f.bytes, uploadProgress(emit, f.id, f.bytes.length, 'service'));
      }
      if (canVerify) {
        const got = await s.verify(f.path);
        const ok = got === hash;
        emit({ event: 'verify', id: f.id, kind: 'service', path: f.path, ok });
        if (!ok)
          throw new DkError({
            error: `${f.path}: the device reads back hash ${got.slice(0, 8)}, expected ${hash.slice(0, 8)}: the card did not keep the file`,
            kind: 'verify',
          });
      }
    }
  }
  const have = new Map((await listModules(s, info)).map((c) => [c.path, c]));
  // the modules of the device's selection (the next boot loads them together with the new file): LOADS names them by file name
  const selected = new Set(hasCap(info, 'LOADS') ? (await s.loadStates()).map((x) => x.name) : []);
  await warnAboutKeys(s, ids, by, library, have, selected, emit);
  const uploaded: string[] = [];
  const onCard: string[] = [];
  for (const id of ids) {
    const m = by.get(id)!;
    emit({ event: 'upload', id, path: m.path, bytes: m.file_size });
    const there = have.get(m.path);
    if (there && there.size === m.file_size && there.hash === m.hash) {
      emit({ event: 'skip', id, reason: 'same hash on the card' });
      onCard.push(id);
    } else {
      const progress = uploadProgress(emit, id, m.file_size);
      await s.put(m.path, m.bytes, progress);
      uploaded.push(id);
    }
    if (canVerify) {
      const got = await s.verify(m.path);
      const ok = got === m.hash;
      emit({ event: 'verify', id, path: m.path, ok });
      if (!ok)
        throw new DkError({
          error: `${m.path}: the device reads back hash ${got.slice(0, 8)}, expected ${m.hash.slice(0, 8)}: the card did not keep the file`,
          kind: 'verify',
        });
    }
  }
  if (deps && canReadHeaders(info)) await removeUnusedServices(s, info, library, emit);
  emit({ event: 'done', restarted: false, selected: [] });
  return deps
    ? { uploaded, onCard, selected: [], restarted: false, refused }
    : { uploaded, onCard, selected: [], restarted: false };
}

/**
 * The Flash job's share (`firmware-state.ts`, after the runtime answers): each `.dks` and `.dkport` on the card that the workbench has a file for is replaced when the card holds other bytes
 * (a flashed runtime can carry another service ABI). A file the workbench has none for stays; a failed upload or verify stops the run.
 * Then each `.dks` and `.dkport` that no module on the card needs is deleted. Returns the paths replaced.
 */
export async function refreshServices(
  s: DkSession,
  deps: InstallDeps,
  library: LibraryModule[],
  emit: Emit = () => {},
): Promise<string[]> {
  const info = await s.info();
  requireRuntime(info);
  const mine = new Map<string, { id: string; bytes: Uint8Array }>([
    ...deps.services.map((f) => [servicePath(f.stem), { id: f.stem, bytes: f.bytes }] as const),
    ...deps.ports.map((f) => [f.path, { id: f.stem, bytes: f.bytes }] as const),
  ]);
  const replaced: string[] = [];
  for (const c of [...(await listServices(s, info)), ...(await listPorts(s, info))]) {
    const f = mine.get(c.path);
    if (!f) continue;
    const bytes = f.bytes;
    const hash = fileHashHex(bytes);
    if (c.size === bytes.length && c.hash === hash) continue;
    emit({ event: 'upload', id: f.id, kind: 'service', path: c.path, bytes: bytes.length });
    await s.put(c.path, bytes, uploadProgress(emit, f.id, bytes.length, 'service'));
    if (hasCap(info, 'VERIFY')) {
      const got = await s.verify(c.path);
      emit({ event: 'verify', id: f.id, kind: 'service', path: c.path, ok: got === hash });
      if (got !== hash)
        throw new DkError({
          error: `${c.path}: the device reads back hash ${got.slice(0, 8)}, expected ${hash.slice(0, 8)}: the card did not keep the file`,
          kind: 'verify',
        });
    }
    replaced.push(c.path);
  }
  // and the stale ones go: no module on the card needs them
  if (canReadHeaders(info)) await removeUnusedServices(s, info, library, emit);
  return replaced;
}

/** A `.dks` or `.dkport` that no `.dkm` on the card hard-needs (directly or through another service) is not wanted any more: delete it. Nothing is deleted when a header cannot be read. */
async function removeUnusedServices(
  s: DkSession,
  info: DkInfoFull,
  library: LibraryModule[],
  emit: Emit,
): Promise<void> {
  const card = [...(await listModules(s, info)), ...(await listServices(s, info)), ...(await listPorts(s, info))];
  const facts = await cardFacts(s, card, library);
  const wanted = neededHashes(facts.needs, facts.provides);
  for (const c of facts.unread ? [] : card) {
    const hash = facts.provides[c.path];
    if (hash === undefined || wanted.has(hash)) continue;
    emit({ event: 'delete', path: c.path, why: 'unused-service' });
    await s.delete(c.path);
  }
}

/** Whether the device answers READ (the headers of its card files can be read). */
const canReadHeaders = (info: DkInfoFull): boolean => hasCap(info, 'READ');

/** The service name hashes the files on the card hard-need: those of the `.dkm` files, and of the `.dks` files they need, and so on. */
function neededHashes(needs: { path: string; needs: Need[] }[], provides: Record<string, number>): Set<number> {
  const wanted = new Set<number>();
  const byHash = new Map(Object.entries(provides).map(([path, hash]) => [hash, path]));
  const queue = needs.filter((n) => n.path.endsWith('.dkm')).flatMap((n) => n.needs);
  while (queue.length) {
    const n = queue.pop()!;
    if (!n.hard || wanted.has(n.hash32)) continue;
    wanted.add(n.hash32);
    const path = byHash.get(n.hash32);
    if (path) queue.push(...(needs.find((x) => x.path === path)?.needs ?? []));
  }
  return wanted;
}

/** The name of a file for a person: `modules/tool/digikit-pluck.dkm` is `digikit-pluck`, `services/fx.dks` is `fx`. */
const leafName = (path: string): string => (path.split('/').pop() ?? path).replace(/\.dk(m|s|port)$/, '');

/**
 * DELETE each path (one request each), then LIST to confirm each is gone. A path that is not on the card is an error before anything is sent.
 * When the card has `.dks` files (and READ works) the delete is planned first: deleting a module also deletes each `.dks` that no remaining module
 * hard-needs (`delete` event with `why: 'unused-service'`), a `.dks` that a remaining module needs is kept (`keep` event), and a needed `.dks` named
 * alone is refused before any DELETE. A failure half way names the files deleted and the files left.
 */
export async function deleteFiles(
  s: DkSession,
  paths: string[],
  emit: Emit = () => {},
): Promise<{ deleted: string[] }> {
  const info = await s.info();
  requireRuntime(info);
  const want = [...new Set(paths)];
  const entries = await s.list();
  const onCard = new Set(entries.map((c) => c.path));
  const missing = want.filter((p) => !onCard.has(p));
  if (missing.length) throw new DkError({ error: `not on the card: ${missing.join(', ')}`, kind: 'request' });
  let extra: string[] = [];
  let kept: { path: string; by: string[] }[] = [];
  const dkFiles = entries.filter((c) => isProvider(c.path) || c.path.endsWith('.dkm'));
  if (hasCap(info, 'READ') && dkFiles.some((c) => isProvider(c.path))) {
    const facts = await cardFacts(s, dkFiles, []);
    if (!facts.unread) {
      const plan = planDelete(facts.needs, want);
      if (plan.refused.length)
        throw new DkError({
          error: plan.refused
            .map(
              (r) =>
                `${leafName(r.path)} ${r.path.endsWith(PORT_EXT) ? 'port file' : 'service'} is needed by ${r.by.map(leafName).join(', ')}. Delete that module first (its services go with it).`,
            )
            .join(' '),
          kind: 'request',
        });
      extra = plan.delete.filter((p) => !want.includes(p));
      kept = plan.kept;
    }
  }
  emit({ event: 'start', device: info.port, paths: want });
  for (const k of kept) emit({ event: 'keep', path: k.path, by: k.by });
  const all = [...want, ...extra];
  const done: string[] = [];
  for (const path of all) {
    emit({ event: 'delete', path, ...(extra.includes(path) ? { why: 'unused-service' } : {}) });
    try {
      await s.delete(path);
    } catch (e) {
      const left = all.filter((p) => !done.includes(p));
      throw new DkError({
        error: `${e instanceof Error ? e.message : String(e)}. Deleted: ${done.join(', ') || 'nothing'}. Not deleted: ${left.join(', ')}`,
        kind: e instanceof DkError ? e.kind : 'device',
      });
    }
    done.push(path);
  }
  const after = new Set((await s.list()).map((c) => c.path));
  const still = all.filter((p) => after.has(p));
  if (still.length) throw new DkError({ error: `still on the card after DELETE: ${still.join(', ')}`, kind: 'device' });
  emit({ event: 'done', deleted: all });
  return { deleted: all };
}

/** The live operations of the runtime's one job (`LOAD`, `UNLOAD`, `RELOAD`). */
export type LiveOp = 'load' | 'unload' | 'reload';

/**
 * A live change of the modules at `paths` (card paths whose files are on the card already; for an unload the file only names the module): no boot. Each change is one job, one after
 * another. The caller tells three outcomes apart, each with a numeric result:
 * - `done`: the change is made (a load: loaded; an unload: not loaded any more; a reload: the new file is loaded).
 * - `refused`: refused before anything changed (an unload or a reload of a module that is not loaded, a load of one that is, an upload is open, the transport plays, the module built
 *   menus, an effect is on a route, a key was dropped, a plan or load check failed, a runtime without the operation): the module is as it was.
 * - `failed`: failed after the old module was torn down (a reload: the load of the new file, its DSP part, or the teardown; a load never tears anything down): the module is not
 *   loaded, as after a plain unload.
 * Neither list is thrown: the caller recovers (select and restart) or reports. A link error rejects. The events are `<op>`, `<op>-refused`, `<op>-failed` and `done`.
 */
export async function liveModules(
  s: DkSession,
  op: LiveOp,
  paths: string[],
  emit: Emit = () => {},
  opts: { withinMs?: number } = {},
): Promise<{ done: string[]; refused: ReloadOutcome[]; failed: ReloadOutcome[] }> {
  const info = await s.info();
  requireRuntime(info);
  const done: string[] = [];
  const refused: ReloadOutcome[] = [];
  const failed: ReloadOutcome[] = [];
  const run = op === 'load' ? s.loadAndWait : op === 'unload' ? s.unloadAndWait : s.reloadAndWait;
  for (const path of paths) {
    emit({ event: op, path });
    try {
      const { result, unloaded } = await run.call(s, path, opts);
      if (result === 0) done.push(path);
      else if (unloaded) {
        const needs = await reportedNeeds(s, path);
        failed.push({ path, result, ...(needs ? { needs } : {}) });
        emit({ event: `${op}-failed`, path, result });
      } else {
        const words = result === E_CONTRACT ? await contractWords(s, path, info.runtime) : undefined;
        const needs = await reportedNeeds(s, path);
        refused.push({ path, result, ...(words ? { words } : {}), ...(needs ? { needs } : {}) });
        emit({ event: `${op}-refused`, path, result });
      }
    } catch (e) {
      const code = e instanceof DkError && e.status !== undefined ? STATUS_CODE.get(e.status) : undefined;
      if (code === undefined || !REFUSED_AT_QUEUE.has(e instanceof DkError ? (e.status ?? '') : '')) throw e;
      refused.push({ path, result: code });
      emit({ event: `${op}-refused`, path, result: code });
    }
  }
  emit(
    op === 'reload' ? { event: 'done', reloaded: done, refused, failed } : { event: 'done', op, done, refused, failed },
  );
  return { done, refused, failed };
}

/** RELOAD of the modules loaded from `paths` (`liveModules`): `reloaded` is its `done`. */
export async function reloadModules(
  s: DkSession,
  paths: string[],
  emit: Emit = () => {},
  opts: { withinMs?: number } = {},
): Promise<{ reloaded: string[]; refused: ReloadOutcome[]; failed: ReloadOutcome[] }> {
  const { done, refused, failed } = await liveModules(s, 'reload', paths, emit, opts);
  return { reloaded: done, refused, failed };
}

/** A path and the status a reload ended with (a number: the runtime's `E_*` code). */
export interface ReloadOutcome {
  path: string;
  result: number;
  /** E_CONTRACT only: the runtime word of the file and of the device, for the refusal text. */
  words?: RuntimeWords;
  /** E_IMPORT only: the platform module the runtime reports as missing from the image (without the `core/` prefix), when it reported one. */
  needs?: string;
}

/** The module the runtime reports its imports need that is not in the image, for the module at `path`; none when it reported nothing or cannot be asked. */
async function reportedNeeds(s: DkSession, path: string): Promise<string | undefined> {
  try {
    const name = path.slice(path.lastIndexOf('/') + 1);
    return (await s.loadStates()).find((m) => m.name === name)?.needs;
  } catch {
    return undefined;
  }
}

/** The words of an E_CONTRACT refusal of the file at `path`; none when the header cannot be read. */
async function contractWords(s: DkSession, path: string, device: number): Promise<RuntimeWords | undefined> {
  try {
    const head = await s.header(path);
    const built = readRuntimeWord(head);
    return built ? { built: built.version, device } : undefined;
  } catch {
    return undefined;
  }
}

/** The statuses of a RELOAD, LOAD or UNLOAD request that mean "not now or not this way": nothing changed and the old module runs. */
const REFUSED_AT_QUEUE = new Set<string>([
  'E_NOT_FOUND',
  'E_LOADED',
  'E_BUSY',
  'E_STATE',
  'E_PROTO',
  'E_FORMAT',
  'E_MSG',
  'E_RELOAD_RETAINED',
]);
const STATUS_CODE = new Map<string, number>([...STATUS, ...LOAD_STATUS].map(([code, name]) => [name, code]));

/**
 * RESTART, wait for the boot (the log: BOOT_START, then FW_READY), then report what MODULES lists. The page expects no module: it only reports what loaded.
 * The waits run on the session's clock (`DkSession.waitForRestart`): no timer of its own.
 */
export async function restartDevice(
  s: DkSession,
  emit: Emit = () => {},
  opts: {
    signal?: AbortSignal;
    stillBooting?: () => boolean;
    bootTimeoutMs?: number;
    loadedTimeoutMs?: number;
  } = {},
): Promise<{ loaded: string[]; missing: string[] }> {
  const info = await s.info();
  requireRuntime(info);
  emit({ event: 'restart' });
  await s.restart();
  emit({ event: 'wait', modules: [] });
  const { bootTimeoutMs, ...rest } = opts;
  const loaded = (await s.waitForRestart({ ...rest, timeoutMs: bootTimeoutMs })).map((m) => m.name);
  emit({ event: 'done', restarted: true, loaded, missing: [] });
  return { loaded, missing: [] };
}
