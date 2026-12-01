import path from 'node:path';
import type { StepDef } from '@digi/workbench-core/calibration/steps.ts';
import type { Device } from '../index.ts';
import { dspModeOf, type EmulatorDsp } from '../emulator/dsp-mode.ts';
import type { ModuleManifest } from '../emulator/module-manifests.ts';
import { digestOf, packCard, parseStoreEntry, type CardPlan, type PackIo } from './card.ts';
import type { DevEmu } from './emu.ts';
import { readState, stateOfBoot, writeState, type DevState, type KeptIo } from './kept.ts';
import { buildStale, reloadKept, type BuildIo, type ReloadOutcome } from './reload.ts';
import type { DeviceReport } from './report.ts';
import { resolveTarget, type DevRequest } from './request.ts';
import { runSteps } from './steps.ts';

/** What booting a daemon takes. */
export interface BootArgs {
  request: DevRequest;
  dsp: EmulatorDsp;
  runDir: string;
  patchSet: string;
  /** The card image the daemon boots on (built from the plan). */
  cardImage: string;
}

/** Everything the loop does to the world, so the tests run it against fakes. */
export interface DevIo extends KeptIo, BuildIo, PackIo {
  manifest(id: string): ModuleManifest;
  patchSets(device: Device): Readonly<Record<string, readonly string[]>>;
  closure(roots: readonly string[]): string[];
  /** The run directory of a request in this mode (its name carries the key of the daemon binary). */
  runDirFor(request: DevRequest, dsp: EmulatorDsp): string;
  /** A temporary directory for the packed files of this call. */
  workDir(runDir: string): string;
  lock(runDir: string, onWait: () => void): Promise<() => void>;
  /** The emulator in RUNDIR, or undefined when none answers. */
  attach(runDir: string, request: DevRequest, dsp: EmulatorDsp): Promise<DevEmu | undefined>;
  boot(args: BootArgs): Promise<DevEmu>;
  buildCard(device: Device, plan: CardPlan): Promise<string>;
  now(): number;
  log(line: string): void;
}

export interface RunOptions {
  /** `--boot`: stop a kept daemon and start from a clean boot. */
  boot?: boolean;
  /** `--require-fresh`: refuse, before anything is built or changed, when a daemon already answers in the run directory (the caller must own the daemon it starts). */
  requireFresh?: boolean;
  /** The key script (steps of `--keys`). */
  steps: StepDef[];
  /** Where `shot` steps write `<out>/<device>/NAME.png`. */
  out: string;
}

/** The status of a running daemon must agree with the mode the manifests ask for. */
export function assertDspMode(status: { dsp?: string; audio?: unknown }, dsp: EmulatorDsp): void {
  if (status.dsp !== dsp || (status.audio != null) !== (dsp === 'sharc'))
    throw new Error(`expected DSP ${dsp}, got dsp=${JSON.stringify(status.dsp)}, audio=${status.audio != null}`);
}

/** Ids of every module a request builds: the closure of the base set, the card modules and the store modules. */
function moduleIds(io: DevIo, roots: readonly string[], cardModules: string[], store: string[]): string[] {
  const stored = store.map(parseStoreEntry).flatMap((e) => (e.kind === 'module' ? [e.id] : []));
  return io.closure([...roots, ...cardModules, ...stored]);
}

/**
 * One device of a call: build what changed, bring a kept daemon (or a new one) to it, play the key script and report. The kept daemon outlives the call
 * (it ends by itself after its idle time, or by `--stop`); a second call finds it by the run directory and reloads instead of booting.
 */
export async function runDevice(request: DevRequest, options: RunOptions, io: DevIo): Promise<DeviceReport> {
  const t0 = io.now();
  const resolved = resolveTarget(request.target, io.patchSets(request.device), io.manifest, io.closure);
  const store = request.store;
  const dsp = dspModeOf({ patchSet: resolved.patchSet, modules: resolved.cardModules, store }, io.manifest);
  io.log(`${request.device}: auto DSP ${dsp}`);
  const runDir = io.runDirFor(request, dsp);
  if (options.requireFresh && (await io.answers(runDir)))
    throw new Error(`a daemon already answers in ${runDir}; it is not this call's, so --require-fresh stops here`);
  const ids = moduleIds(io, resolved.patchSet.roots, resolved.cardModules, store);
  const rebuilt = await buildStale(io, new Map(ids.map((id) => [id, io.manifest(id).dir])));
  const tBuilt = io.now();
  const unlock = await io.lock(runDir, () => io.log(`Waiting for another dk:dev call in ${path.basename(runDir)}...`));
  let emu: DevEmu | undefined;
  try {
    const work = io.workDir(runDir);
    const plan = await packCard(
      io,
      request.device,
      { cardModules: resolved.cardModules, store: store.map(parseStoreEntry), trace: request.trace },
      work,
    );
    const wanted = digestOf(plan);
    const tCard = io.now();
    let outcome: ReloadOutcome | undefined;
    let fellBack: string | undefined;
    let startedDaemon = false;
    let state: DevState | undefined = readState(runDir);
    emu = options.boot ? undefined : await io.attach(runDir, request, dsp);
    if (emu) {
      assertDspMode(await emu.status(), dsp);
      const kept = await reloadKept(emu, plan, wanted, state);
      state = kept.state;
      outcome = kept.outcome;
      if (outcome.needBoot) {
        // Ownership rule: a daemon is stopped here only when it is the kept daemon of this very request (the run directory name carries its target, device,
        // mode and binary key). Another daemon is never reached from here; a caller that must own its daemon passes requireFresh and is refused above.
        fellBack = outcome.needBoot;
        await emu.stop();
        emu = undefined;
      } else if (state) writeState(runDir, state);
    }
    const tReloaded = io.now();
    if (!emu) {
      if (options.boot && (await io.answers(runDir))) await io.quit(runDir);
      const cardImage = await io.buildCard(request.device, plan);
      emu = await io.boot({ request, dsp, runDir, patchSet: resolved.patchSet.name, cardImage });
      assertDspMode(await emu.status(), dsp);
      writeState(runDir, stateOfBoot(wanted));
      startedDaemon = true;
      outcome = {
        path: 'boot',
        ...(options.boot
          ? { reason: 'boot forced (--boot)' }
          : fellBack === undefined
            ? { reason: 'no kept daemon' }
            : {}),
      };
      if (options.boot) fellBack = undefined;
    }
    const tStarted = io.now();
    const out = path.join(options.out, request.device);
    const steps = await runSteps(emu, options.steps, out);
    const tSteps = io.now();
    const s = (a: number, b: number) => Math.round((b - a) / 10) / 100;
    return {
      device: request.device,
      dsp,
      target: request.target,
      runDir,
      path: outcome!.path,
      ...(outcome!.reason ? { reason: outcome!.reason } : {}),
      ...(fellBack ? { fellBack } : {}),
      ...(outcome!.runtime ? { runtime: outcome!.runtime } : {}),
      ...(outcome!.modules ? { modules: outcome!.modules } : {}),
      rebuilt,
      startedDaemon,
      seconds: {
        build: s(t0, tBuilt),
        card: s(tBuilt, tCard),
        reload: s(tCard, tReloaded),
        start: s(tReloaded, tStarted),
        steps: s(tStarted, tSteps),
        total: s(t0, tSteps),
      },
      steps,
      out,
    };
  } finally {
    try {
      await emu?.detach();
    } finally {
      unlock();
    }
  }
}
