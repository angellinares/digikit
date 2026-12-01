// Default modules: run-time modules the desktop workbench installs and enables together with the firmware (devices/*.toml `[digikit] default_modules`).
// The pure part, with no DOM and no Tauri: the user's unticked choices and the install run over a few operations (tested with fakes). The run:
// wait until the runtime answers, upload and verify each ticked module, then select the modules that are not loaded yet (what the runtime loaded
// before stays selected) and restart once. A failure names the module; the firmware flash itself is not undone.

import { MAX_SELECTION } from '@digi/dk-session';

/** What the list shows of a default module. */
export interface DefaultModuleEntry {
  /** The module id: `digikit/remote`. */
  id: string;
  /** One line, from the module's own `module.toml` (`summary`). */
  summary: string;
}

/** The ids the user unticked, per device id; everything else is ticked. */
export type Unticked = Record<string, string[]>;

export function parseUnticked(json: string | null): Unticked {
  try {
    const v = JSON.parse(json ?? '{}') as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
    const out: Unticked = {};
    for (const [device, ids] of Object.entries(v))
      if (Array.isArray(ids) && ids.every((id) => typeof id === 'string')) out[device] = ids as string[];
    return out;
  } catch {
    return {};
  }
}

export function withTick(unticked: Unticked, device: string, id: string, on: boolean): Unticked {
  const rest = (unticked[device] ?? []).filter((x) => x !== id);
  return { ...unticked, [device]: on ? rest : [...rest, id] };
}

/** The ids of `entries` that are ticked for the device, in list order. */
export const tickedIds = (entries: DefaultModuleEntry[], unticked: Unticked, device: string): string[] =>
  entries.filter((e) => !(unticked[device] ?? []).includes(e.id)).map((e) => e.id);

/** The device file's patch set the Firmware page asks for: `device`, or with the Custom boot screen toggle the same roots plus core/introblank. */
export const patchSetFor = (customBootScreen: boolean): string => (customBootScreen ? 'device-introblank' : 'device');

/** What the toggle says under its label. */
export const CUSTOM_BOOT_SCREEN_HELP =
  'Replaces the Elektron intro with black until a boot screen module takes over. Needs the Boot screens module.';

/** The text of the Default modules button. */
export const defaultsLabel = (ticked: number): string => `Default modules (${ticked})`;

/** A default module failed: `id` is the module, `message` the reason. */
export class DefaultModuleError extends Error {
  readonly id: string;
  constructor(id: string, reason: string) {
    super(`${id}: ${reason}`);
    this.id = id;
    this.name = 'DefaultModuleError';
  }
}

/** What the run needs of a device (a protocol session with the library of built modules, or a fake). */
export interface DefaultOps {
  /**
   * Make sure each module has its `.dkm` for this device: the cached build or a compile (the same step as Transfer's Install). Returns the reason for each
   * module that does not build; `pathOf` answers after it.
   */
  build(ids: string[], progress: (text: string) => void): Promise<Record<string, string>>;
  /** The store path of the module's `.dkm` for this device, or undefined when the library has none (valid after `build`). */
  pathOf(id: string): string | undefined;
  /** Resolves once the runtime answers INFO; throws when it does not in time. */
  waitForRuntime(): Promise<void>;
  /** Upload and verify one module; `same` when the card already had the same file. */
  upload(id: string): Promise<'uploaded' | 'same'>;
  /** The ids of the modules loaded now. */
  loaded(): Promise<string[]>;
  /** Save the selection (what the next boot loads). */
  select(paths: string[]): Promise<void>;
  /** Restart and wait for the boot; the ids loaded after it. */
  restart(opts?: { signal?: AbortSignal; stillBooting?: () => boolean }): Promise<string[]>;
}

export interface DefaultProgress {
  text: string;
  /** Steps done of `total`. */
  done: number;
  total: number;
}

/** The user's cancel; `isCancelled` (modules/backend.ts) knows the kind. */
const cancelled = (): Error => Object.assign(new Error('cancelled'), { kind: 'cancelled' });

const reason = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Install and enable `ids`. Returns one line for each module and for the enabling; throws `DefaultModuleError` for the first that fails. */
export async function installDefaults(
  ops: DefaultOps,
  ids: string[],
  progress: (p: DefaultProgress) => void = () => {},
  opts: { signal?: AbortSignal; stillBooting?: () => boolean } = {},
): Promise<string[]> {
  if (ids.length === 0) return [];
  const lines: string[] = [];
  const total = ids.length + 2;
  const wrap = async <T>(id: string, step: Promise<T>): Promise<T> => {
    try {
      return await step;
    } catch (e) {
      if ((e as { kind?: string })?.kind === 'cancelled') throw e;
      throw e instanceof DefaultModuleError ? e : new DefaultModuleError(id, reason(e));
    }
  };
  progress({ text: 'Preparing the modules', done: 0, total });
  const failures = await ops.build(ids, (text) => progress({ text, done: 0, total }));
  for (const id of ids) {
    if (failures[id] !== undefined) throw new DefaultModuleError(id, `it did not build: ${failures[id]}`);
    if (!ops.pathOf(id)) throw new DefaultModuleError(id, 'the library has no module of this id for this device');
  }
  progress({ text: 'Waiting for the runtime to answer', done: 0, total });
  await wrap(ids[0]!, ops.waitForRuntime());
  const uploaded = new Set<string>();
  for (const [i, id] of ids.entries()) {
    if (opts.signal?.aborted) throw cancelled();
    progress({ text: `Installing ${id} (${i + 1} of ${ids.length})`, done: i + 1, total });
    const result = await wrap(id, ops.upload(id));
    if (result === 'uploaded') uploaded.add(id);
    lines.push(`${id}: ${result === 'same' ? 'already on the card' : 'uploaded'}`);
  }
  const loaded = await wrap(ids[0]!, ops.loaded());
  // a module not loaded yet, or one whose file on the card was just replaced (the loaded copy is the old build): the restart loads the card's file
  const missing = ids.filter((id) => !loaded.includes(id) || uploaded.has(id));
  if (missing.length === 0) {
    lines.push('already enabled');
    return lines;
  }
  const paths = [...new Set([...loaded, ...ids].map((id) => ops.pathOf(id)).filter((p): p is string => !!p))];
  if (paths.length > MAX_SELECTION)
    throw new DefaultModuleError(
      missing[0]!,
      `the selection would hold ${paths.length} modules, the limit is ${MAX_SELECTION}`,
    );
  progress({ text: `Enabling ${missing.join(', ')}: restarting the runtime`, done: ids.length + 1, total });
  await wrap(missing[0]!, ops.select(paths));
  const after = await wrap(missing[0]!, ops.restart(opts));
  const still = missing.filter((id) => !after.includes(id));
  if (still.length)
    throw new DefaultModuleError(still[0]!, 'it is not loaded after the restart (see the Log for the reason)');
  lines.push(`enabled ${missing.join(', ')} (restarted once)`);
  progress({ text: 'Default modules installed', done: total, total });
  return lines;
}
