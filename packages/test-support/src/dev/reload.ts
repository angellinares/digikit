import fs from 'node:fs';
import { RpcError } from '@digi/control-client';
import type { DevEmu, DevReloadReport } from './emu.ts';
import { cardChange, type CardPlan, type PlanDigest } from './card.ts';
import type { DevState } from './kept.ts';

/** What `patchkit build` does for the modules of a request. */
export interface BuildIo {
  patchkit(args: string[]): Promise<{ stdout: string }>;
}

/**
 * Build the objects whose sources changed (`patchkit build`; unchanged objects cost nothing). Returns the ids of the modules that were rebuilt, and fails with the
 * compiler's text when a build fails. DIRS maps a module id to its folder.
 */
export async function buildStale(io: BuildIo, dirs: ReadonlyMap<string, string>): Promise<string[]> {
  if (dirs.size === 0) return [];
  const folders = [...dirs.values()];
  const status = JSON.parse((await io.patchkit(['build', ...folders, '--status'])).stdout) as Record<string, string>;
  const rebuilt: string[] = [];
  for (const [id, folder] of dirs) {
    if (status[folder] === 'unchanged') continue;
    const { stdout } = await io.patchkit(['build', folder]);
    if (stdout.split('\n').some((line) => line && !line.includes('unchanged'))) rebuilt.push(id);
  }
  return rebuilt;
}

/** How a call reached the screen the key script starts from. */
export interface ReloadOutcome {
  /** `swap`, `boot` (also a fallback), `dsp`, `none`: the runtime's `dev.reload` paths; `modules`: content modules reloaded by the runtime without a boot. */
  path: 'swap' | 'boot' | 'dsp' | 'none' | 'modules';
  reason?: string;
  /** The reply of `dev.reload` (the byte swap or the boot it did). */
  runtime?: DevReloadReport;
  /** The card paths of the modules the runtime reloaded. */
  modules?: string[];
  /** Set when the kept daemon cannot get there: the caller stops it and boots. */
  needBoot?: string;
}

/** The daemon's refusal that means "boot": its image has no patch record to compare with. */
const isNoRecord = (error: unknown): boolean => error instanceof RpcError && /no patch record/.test(error.message);

/** The text of a refused or failed module reload. */
const refusal = (what: 'refused' | 'failed', path: string, result: number): string =>
  what === 'failed'
    ? `the reload of ${path} failed after the old module was removed (status ${result})`
    : result === -87
      ? `${path}: the DSP loader holds a module it could not release`
      : `${path} was not reloaded (status ${result}); the old module still runs`;

/**
 * Bring a kept daemon to the plan, choosing by what changed:
 * - the runtime image, `core/ui` and the digikit menu (the runtime itself): the emulator's byte swap, `dev.reload`, as the workbench calls it;
 * - a content module: its `.dkm` goes on the card and the runtime reloads the whole module (`RELOAD`), the same on the emulator and on a device;
 * - a module added or removed, the selection, a service, the port file or a store file: a boot (`needBoot`), as is a refusal of the reload.
 * The state tells which module files run and which are on the card. The new state is returned in `state`.
 */
export async function reloadKept(
  emu: DevEmu,
  plan: CardPlan,
  wanted: PlanDigest,
  state: DevState | undefined,
): Promise<{ outcome: ReloadOutcome; state: DevState | undefined }> {
  if (!state) return { outcome: { path: 'boot', needBoot: 'no record of the card the daemon runs' }, state };
  let runtime: DevReloadReport;
  try {
    runtime = await emu.devReload();
  } catch (error) {
    if (isNoRecord(error))
      return { outcome: { path: 'boot', needBoot: 'the running image has no patch record' }, state };
    throw error;
  }
  // a boot loads the card as it is mounted; a swap restores the ready state of the boot that started the baseline
  const next: DevState = {
    ...state,
    running: runtime.path === 'boot' ? state.card : runtime.path === 'swap' ? state.bootRunning : state.running,
  };
  const change = cardChange(next.running, next.card, wanted);
  const base = {
    path: runtime.path,
    ...(runtime.reason ? { reason: runtime.reason } : {}),
    runtime,
  } satisfies ReloadOutcome;
  if (change.kind === 'none') return { outcome: base, state: next };
  if (change.kind === 'boot') return { outcome: { ...base, needBoot: change.reason }, state: next };
  const byPath = new Map(plan.modules.map((m) => [m.path, m]));
  for (const path of change.paths) {
    if (next.card.modules[path] === wanted.modules[path]) continue;
    await emu.modules.put(path, fs.readFileSync(byPath.get(path)!.file));
    next.card = { ...next.card, modules: { ...next.card.modules, [path]: wanted.modules[path]! } };
  }
  const done = await emu.modules.reload(change.paths);
  const problems = [
    ...done.refused.map((r) => refusal('refused', r.path, r.result)),
    ...done.failed.map((r) => refusal('failed', r.path, r.result)),
  ];
  next.running = {
    ...next.running,
    modules: { ...next.running.modules, ...Object.fromEntries(done.reloaded.map((p) => [p, wanted.modules[p]!])) },
  };
  if (problems.length) return { outcome: { ...base, needBoot: problems.join('; ') }, state: next };
  return {
    outcome: { path: 'modules', modules: done.reloaded, runtime: runtime.path === 'none' ? undefined : runtime },
    state: next,
  };
}
