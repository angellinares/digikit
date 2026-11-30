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
import { withReusablePatchedSession } from '../../reusable-session.ts';
import type { RuntimeCase } from '../../test-runtime.ts';
import { timePhase } from '../../timing.ts';
import { startNoProgressWatchdog, type Watchdog } from '../../watchdog.ts';
import { record } from '../artifacts.ts';
import { claimRunDir, FIRMWARE, options } from '../devices.ts';
import { bounded } from '../guest-access.ts';
import type { RunDirClaim } from '../run-claim.ts';
import { RuntimeClaims } from '../runtime-claims.ts';
import {
  planSymbol,
  prepareOfflineWith,
  prepareRuntimePlanListedOffline,
  prepareRuntimePlanOffline,
  type PreparedRuntimePlan,
} from '../runtime-plan.ts';
import { runtimeWatchEnv } from '../write-safety.ts';
import { bootIdentityGuard } from './boot-guard.ts';
import type { ResolvedImage } from './image.ts';
import { LifetimeSafetyWatch } from './lifetime-safety-watch.ts';
import { presetBaselines } from './preset-cards.ts';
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

export { bootIdentityGuard };

/** The daemon options the rig's resolved options set. */
function sessionArgs(r: ResolvedRigOptions) {
  return {
    dsp: r.dsp,
    startEmpty: r.startEmpty,
    mirror: r.mirror,
    ...(r.stallMs !== undefined ? { stallMs: r.stallMs } : {}),
  };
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
            : prepareRuntimePlanOffline(
                { ...target, runtime: { patchSet: image.patchSet } },
                artifacts,
                artifacts,
                image.symbols,
              );
      }
    },
    startSession: ({ claim, env, onSession }) =>
      Session.start({
        ...options(device),
        ...sessionArgs(r),
        env,
        onSession,
        ...(claim ? { runDir: claim.dir, snapshotDir: claim.snapshotDir } : {}),
        runtime: { patchSet: r.image.patchSet, reuse: r.lifecycle === 'reusable' },
      }),
    startWatchdog: (session) => startNoProgressWatchdog(session),
  };
}

/** State that outlives one daemon of a reusable fixture: a restart after a failed case makes a new watch over the same claims, overlays and epochs. */
export interface SharedWatchState {
  claims: RuntimeClaims;
  overlays: string[];
  epochs: Set<number>;
}

/** What the start sequence makes before the daemon runs: the artifacts, the image, the write watch and the daemon environment. */
export interface RigParts {
  readonly artifacts: string;
  readonly prepared: PreparedRuntimePlan | undefined;
  readonly watch: LifetimeSafetyWatch | undefined;
}

function refuseReplay(steps: RigSteps, r: ResolvedRigOptions, scope: string): void {
  if (!steps.replayRequested()) return;
  if (r.replay === 'refuse')
    throw new Error(`${scope}: DIGI_REPLAY is set and this rig does not serve traces: it would start a real emulator`);
  throw new Error(`${scope}: serving a trace is not wired yet`);
}

/** Steps 3 and 4 of the start sequence, for the daemon of a rig and for each daemon of a reusable fixture. */
async function prepareRigParts(
  steps: RigSteps,
  r: ResolvedRigOptions,
  scope: string,
  shared?: SharedWatchState,
): Promise<RigParts & { env: Record<string, string> }> {
  const artifacts = steps.makeArtifacts(scope);
  const prepared = await withinRuntimeDeadline(Date.now() + PRE_SOCKET_HANG_MS, () =>
    steps.prepareImage(r.image, artifacts),
  );
  if (prepared && r.image.hasRuntime) planSymbol(prepared.plan, 'DKRT_BOOT');
  const policy = r.safety.policy;
  const watchOutput = path.join(artifacts, 'writewatch.jsonl');
  const watch =
    prepared && r.image.hasRuntime && policy !== 'off'
      ? new LifetimeSafetyWatch({
          device: r.device,
          watchOutput,
          artifacts,
          policy,
          storeExtra: r.safety.storeExtra,
          ...shared,
        })
      : undefined;
  const watchEnv = watch && prepared ? runtimeWatchEnv(prepared.planFile, watchOutput) : {};
  record(artifacts, 'watch-environment', watchEnv);
  const userEnv = typeof r.env === 'function' ? r.env(prepared) : r.env;
  return {
    artifacts,
    prepared,
    watch,
    env: { ...watchEnv, ...(r.relaxFs ? { DIGI_COLD_RELAX_FS: '1' } : {}), ...userEnv },
  };
}

/** The checks after the daemon has closed: the safety report to the policy's hook, then the suite's evidence. */
async function afterCloseChecks(r: ResolvedRigOptions, watch: LifetimeSafetyWatch | undefined): Promise<void> {
  if (watch) r.safety.onClose?.(watch.afterClose());
  await r.evidence.afterClose?.();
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
  shared?: SharedWatchState,
): Promise<RigStart & { cleanup(failed: boolean): void; watchdog(): Watchdog | undefined }> {
  refuseReplay(steps, r, scope);
  const claim = r.runDir === 'claimed' ? steps.claimRunDir() : undefined;
  let session: Session | undefined;
  let watchdog: Watchdog | undefined;
  try {
    const { artifacts, prepared, watch, env } = await prepareRigParts(steps, r, scope, shared);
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

/** Hooks of a reusable fixture. */
export interface RigFixtureHooks {
  /** After the image is prepared and before the daemon starts (the suite's own artifacts). */
  afterPrepare?: (parts: RigParts) => void;
}

/** What a reusable fixture gives its suite wrapper. */
export interface RigFixture {
  /** Every case reloads a baseline in the one daemon (`withReusablePatchedSession`). */
  readonly fixture: ReturnType<typeof withReusablePatchedSession>;
  /** The parts of the current daemon; throws before it is prepared. */
  parts(): RigParts;
  /** A baseline of `cards.presets` once the first daemon booted. */
  baseline(tag: string): RuntimeBaseline;
}

export interface RuntimeRig {
  readonly options: ResolvedRigOptions;
  /** The overlays exported at the case ends, shared by every daemon of the rig (the suite's evidence appends to it). */
  readonly overlays: string[];
  /** Notes the emulator epoch of a boot for the safety check. */
  rememberEpoch(epoch: unknown): void;
  /** Runs the start sequence once. */
  start(): Promise<RigStart>;
  /**
   * The reusable lifecycle, one daemon for a test file: the start sequence's image, watch and environment, the baselines of `cards.presets`, the claims and
   * evidence at each case end and the checks after close. Registers the test hooks (call it where `withReusablePatchedSession` is called).
   */
  reusable(hooks?: RigFixtureHooks): RigFixture;
  /** At a case end: the claims and epoch of the boot, then the suite's evidence, under one deadline. */
  endCase(runtime: RuntimeCase): Promise<void>;
  /** Idempotent: stops the watchdog, closes the daemon, checks the lifetime safety and gives the run dir back. A rig that never started closes to nothing. */
  close(): Promise<void>;
}

/**
 * One rig for every session kind that runs the runtime on an owned daemon. Staged move: the fixtures of the FX suites use `reusable`; the parts that need
 * a case loop of their own (reload, the card helpers) are not wired.
 */
export function runtimeRig(device: Device, scope: string, o: RigOptions = {}, steps?: RigSteps): RuntimeRig {
  const resolved = resolveRigOptions(device, o);
  const use = steps ?? defaultSteps(device, resolved);
  const shared: SharedWatchState = { claims: new RuntimeClaims(), overlays: [], epochs: new Set() };
  let started: (RigStart & { cleanup(failed: boolean): void; watchdog(): Watchdog | undefined }) | undefined;
  let starting: Promise<RigStart> | undefined;
  let closing: Promise<void> | undefined;
  let current: RigParts | undefined;
  let cases = 0;
  const rememberEpoch = (epoch: unknown) => {
    if (typeof epoch !== 'number') throw new Error(`${scope}: runtime status lacks epoch`);
    shared.epochs.add(epoch);
  };
  const endCase = async (runtime: RuntimeCase) => {
    if (!current) throw new Error(`${scope}: the rig is not started`);
    const { watch, prepared } = current;
    const tag = `case-${++cases}`;
    const deadline = Date.now() + CASE_END_DEADLINE_MS;
    if (watch && prepared) await withinRuntimeDeadline(deadline, () => watch.endCase(runtime.session, prepared.plan));
    await withinRuntimeDeadline(deadline, async () => resolved.evidence.caseEnd?.(runtime, tag));
  };
  return {
    options: resolved,
    overlays: shared.overlays,
    rememberEpoch,
    start() {
      if (starting) throw new Error(`${scope}: the rig was started already`);
      return (starting = startRig(use, resolved, scope, shared).then((result) => {
        current = result;
        return (started = result);
      }));
    },
    reusable(hooks = {}) {
      if (resolved.lifecycle !== 'reusable') throw new Error(`${scope}: reusable() needs lifecycle 'reusable'`);
      const { presets, inventory } = resolved.cards;
      let baselines = new Map<string, RuntimeBaseline>();
      const fixture = withReusablePatchedSession(
        {
          ...options(device),
          ...sessionArgs(resolved),
          patchSet: resolved.image.patchSet,
          runDirClaim: () => {
            refuseReplay(use, resolved, scope);
            return resolved.runDir === 'claimed' ? use.claimRunDir() : undefined;
          },
          env: async () => {
            const { env, ...parts } = await prepareRigParts(use, resolved, scope, shared);
            current = parts;
            console.info(`${scope}: safety artifacts:`, parts.artifacts);
            hooks.afterPrepare?.(parts);
            return env;
          },
        },
        {
          prepareBaseline: async (session) => {
            rememberEpoch((await bounded(() => session.status())).epoch);
            if (!presets || !inventory)
              throw new Error(`${scope}: a reusable rig needs cards.presets and cards.inventory`);
            const built = await presetBaselines(device, { presets, inventory }, current!.artifacts, current!.prepared);
            baselines = built.baselines;
            current!.watch?.addCardServices(built.services);
            const initial = baselines.get(resolved.cards.initialPreset ?? '');
            if (!initial) throw new Error(`${scope}: unknown initial preset ${String(resolved.cards.initialPreset)}`);
            return initial;
          },
          finishCase: endCase,
          tempDirs: () => (current ? [current.artifacts] : []),
          afterClose: async () => afterCloseChecks(resolved, current?.watch),
        },
        scope,
      );
      return {
        fixture,
        parts() {
          if (!current) throw new Error(`${scope}: the rig is not prepared`);
          return current;
        },
        baseline(tag) {
          const baseline = baselines.get(tag);
          if (!baseline) throw new Error(`unknown or unprepared route preset ${tag}`);
          return baseline;
        },
      };
    },
    endCase,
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
          await afterCloseChecks(resolved, watch);
        } catch (error) {
          errors.push(error);
        }
        started.cleanup(errors.length > 0);
        if (errors.length) throw aggregate(errors, 'rig shutdown or post-close evidence failed');
      })());
    },
  };
}
