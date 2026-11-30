import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  PRE_SOCKET_HANG_MS,
  Session,
  withinRuntimeDeadline,
  type Device,
  type RuntimeBaseline,
} from '@digi/test-support';
import { aggregate } from '../../aggregate-error.ts';
import type { RuntimeCase } from '../../test-runtime.ts';
import { timePhase } from '../../timing.ts';
import { startNoProgressWatchdog, type Watchdog } from '../../watchdog.ts';
import { record } from '../artifacts.ts';
import { claimRunDir, FIRMWARE, options } from '../devices.ts';
import type { RunDirClaim } from '../run-claim.ts';
import {
  planSymbol,
  prepareOfflineWith,
  prepareRuntimePlanListedOffline,
  prepareRuntimePlanOffline,
  type PreparedRuntimePlan,
} from '../runtime-plan.ts';
import { runtimeWatchEnv } from '../write-safety.ts';
import type { ResolvedImage } from './image.ts';
import { LifetimeSafetyWatch } from './lifetime-safety-watch.ts';
import { resolveRigOptions, type ResolvedRigOptions } from './rig-defaults.ts';
import type { RigOptions } from './rig-options.ts';

/** The bound of one case end: its evidence and the claims noted at it. */
export const CASE_END_DEADLINE_MS = 10_000;

/** What a started rig holds. */
export interface RigStart {
  readonly session: Session;
  readonly artifacts: string;
  /** Undefined for a `daemon` image: the daemon patches stock itself, there is no plan. */
  readonly prepared: PreparedRuntimePlan | undefined;
  /** Undefined without a runtime image or with `safety.policy: 'off'`. */
  readonly watch: LifetimeSafetyWatch | undefined;
}

/** The effects of the start sequence, so the sequence itself runs against fakes. */
export interface RigSteps {
  /** `DIGI_REPLAY` names a trace. */
  replayRequested(): boolean;
  claimRunDir(): RunDirClaim | undefined;
  makeArtifacts(scope: string): string;
  prepareImage(image: ResolvedImage, artifacts: string): Promise<PreparedRuntimePlan | undefined>;
  startSession(args: {
    claim: RunDirClaim | undefined;
    env: Record<string, string>;
    onSession: (session: Session) => void;
  }): Promise<Session>;
  startWatchdog(session: Session): Watchdog;
}

/** The guard of a baseline: the runtime's boot identity (8 bytes at `DKRT_BOOT`) must not be written. A plain image has no runtime to protect. */
export function bootIdentityGuard(
  prepared: PreparedRuntimePlan | undefined,
  hasRuntime: boolean,
): RuntimeBaseline['guard'] {
  if (!hasRuntime || !prepared) return { protect: [], allow_pc: [] };
  const boot = planSymbol(prepared.plan, 'DKRT_BOOT');
  return { protect: [{ lo: boot, hi: boot + 8, label: 'runtime boot identity' }], allow_pc: [] };
}

function defaultSteps(device: Device, r: ResolvedRigOptions): RigSteps {
  const target = { device, firmware: FIRMWARE[device] };
  return {
    replayRequested: () => Boolean(process.env.DIGI_REPLAY),
    claimRunDir: () => claimRunDir(device),
    makeArtifacts: (scope) =>
      fs.mkdtempSync(path.join(os.tmpdir(), `digi-${scope.split(':')[0]!.replace(/\W+/g, '-')}-${device}-`)),
    async prepareImage(image, artifacts) {
      switch (image.source) {
        case 'daemon':
          return undefined;
        case 'patchExec':
          if (!image.exec)
            throw new Error(
              `${device} has no prebuilt images: the rig needs image.exec (kind patchExec) to build its image`,
            );
          return prepareOfflineWith(image.exec, target, artifacts, artifacts, image.symbols);
        case 'listed':
          return image.roots
            ? prepareRuntimePlanListedOffline(target, artifacts, artifacts, image.symbols, { modules: image.roots })
            : prepareRuntimePlanOffline(target, artifacts, artifacts, image.symbols);
      }
    },
    startSession: ({ claim, env, onSession }) =>
      Session.start({
        ...options(device),
        dsp: r.dsp,
        env,
        onSession,
        startEmpty: r.startEmpty,
        mirror: r.mirror,
        ...(r.stallMs !== undefined ? { stallMs: r.stallMs } : {}),
        ...(claim ? { runDir: claim.dir, snapshotDir: claim.snapshotDir } : {}),
        runtime: { patchSet: r.image.patchSet, reuse: r.lifecycle === 'reusable' },
      }),
    startWatchdog: (session) => startNoProgressWatchdog(session),
  };
}

/**
 * The start sequence of a rig, one place for what every session kind needs, in order:
 * 1. the replay guard: a trace replay never starts a real daemon unless the rig serves it;
 * 2. the run-dir claim (a reusable rig), released as failed if anything below fails;
 * 3. the artifacts directory and the image (a hang guard bounds the phases before the daemon has a socket);
 * 4. the write watch with its claims, built together (`LifetimeSafetyWatch`), and the daemon environment;
 * 5. the daemon, with the no-progress watchdog attached as soon as it is connected, timed as `session.startup`;
 * 6. a failed start stops the watchdog, closes the daemon keeping its diagnostics and gives the run dir back as failed.
 */
export async function startRig(
  steps: RigSteps,
  r: ResolvedRigOptions,
  scope: string,
): Promise<RigStart & { cleanup(failed: boolean): void; watchdog(): Watchdog | undefined }> {
  if (steps.replayRequested()) {
    if (r.replay === 'refuse')
      throw new Error(
        `${scope}: DIGI_REPLAY is set and this rig does not serve traces: it would start a real emulator`,
      );
    throw new Error(`${scope}: serving a trace is not wired yet`);
  }
  const claim = r.runDir === 'claimed' ? steps.claimRunDir() : undefined;
  let session: Session | undefined;
  let watchdog: Watchdog | undefined;
  try {
    const artifacts = steps.makeArtifacts(scope);
    const prepared = await withinRuntimeDeadline(Date.now() + PRE_SOCKET_HANG_MS, () =>
      steps.prepareImage(r.image, artifacts),
    );
    const policy = r.safety.policy;
    const watch =
      prepared && r.image.hasRuntime && policy !== 'off'
        ? new LifetimeSafetyWatch({
            device: r.device,
            watchOutput: path.join(artifacts, 'writewatch.jsonl'),
            artifacts,
            policy,
            storeExtra: r.safety.storeExtra,
          })
        : undefined;
    const watchEnv =
      watch && prepared ? runtimeWatchEnv(prepared.planFile, path.join(artifacts, 'writewatch.jsonl')) : {};
    record(artifacts, 'watch-environment', watchEnv);
    const userEnv = typeof r.env === 'function' ? r.env(prepared) : r.env;
    const env = { ...watchEnv, ...(r.relaxFs ? { DIGI_COLD_RELAX_FS: '1' } : {}), ...userEnv };
    session = await timePhase(
      'session.startup',
      () =>
        steps.startSession({
          claim,
          env,
          onSession: (started) => {
            session = started;
            watchdog = steps.startWatchdog(started);
          },
        }),
      { scope, device: r.device },
    );
    return {
      session,
      artifacts,
      prepared,
      watch,
      watchdog: () => watchdog,
      cleanup: (failed) => {
        if (failed)
          for (const entry of session?.writtenSnapshots ?? []) fs.rmSync(entry, { recursive: true, force: true });
        claim?.release(failed);
      },
    };
  } catch (error) {
    watchdog?.stop();
    await session?.close({ preserveDiagnostics: true }).catch(() => undefined);
    claim?.release(true);
    throw error;
  }
}

export interface RuntimeRig {
  readonly options: ResolvedRigOptions;
  /** Runs the start sequence once. */
  start(): Promise<RigStart>;
  /** At a case end: the claims and epoch of the boot, then the suite's evidence, under one deadline. */
  endCase(runtime: RuntimeCase): Promise<void>;
  /** Idempotent: stops the watchdog, closes the daemon, checks the lifetime safety and gives the run dir back. A rig that never started closes to nothing. */
  close(): Promise<void>;
}

/**
 * One rig for every session kind that runs the runtime on an owned daemon. PR 1 of the staged move: no test calls it yet, and the parts that need
 * a case loop (baselines, reload, the card helpers) are not wired.
 */
export function runtimeRig(device: Device, scope: string, o: RigOptions = {}, steps?: RigSteps): RuntimeRig {
  const resolved = resolveRigOptions(device, o);
  const use = steps ?? defaultSteps(device, resolved);
  let started: (RigStart & { cleanup(failed: boolean): void; watchdog(): Watchdog | undefined }) | undefined;
  let starting: Promise<RigStart> | undefined;
  let closing: Promise<void> | undefined;
  let cases = 0;
  return {
    options: resolved,
    start() {
      if (starting) throw new Error(`${scope}: the rig was started already`);
      return (starting = startRig(use, resolved, scope).then((result) => (started = result)));
    },
    async endCase(runtime) {
      if (!started) throw new Error(`${scope}: the rig is not started`);
      const { watch, prepared, session } = started;
      const tag = `case-${++cases}`;
      const deadline = Date.now() + CASE_END_DEADLINE_MS;
      if (watch && prepared) await withinRuntimeDeadline(deadline, () => watch.endCase(session, prepared.plan));
      await withinRuntimeDeadline(deadline, async () => resolved.evidence.caseEnd?.(runtime, tag));
    },
    close() {
      return (closing ??= (async () => {
        await starting?.catch(() => undefined);
        if (!started) return;
        const { session, watch } = started;
        started.watchdog()?.stop();
        const errors: unknown[] = [];
        try {
          await session.close();
        } catch (error) {
          errors.push(error);
        }
        try {
          if (watch) resolved.safety.onClose?.(watch.afterClose());
          await resolved.evidence.afterClose?.();
        } catch (error) {
          errors.push(error);
        }
        started.cleanup(errors.length > 0);
        if (errors.length) throw aggregate(errors, 'rig shutdown or post-close evidence failed');
      })());
    },
  };
}
