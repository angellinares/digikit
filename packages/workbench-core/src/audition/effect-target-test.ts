// Bind a declarative send test to the selected target and its observed FX state.

import {
  RuntimeEvents,
  parseSoftwareVersion,
  RPC_SOFTWARE_VERSION,
  matchesParameterChange,
  waitClock,
  wallClock,
  withParameterObserver,
  type Clock,
  type DkSession,
  type MidiSink,
  type ParameterKey,
} from '@digi/dk-session';
import type { WorkbenchRegistry as Registry } from '../data/workbench-devices';
import type { CheckTakes } from '../host/target-fixture.ts';
import { sessionEffects } from '../calibration/effects.ts';
import type { TargetBinding } from '../transfer/target';
import { captureEffectTake, type CaptureHost, type CaptureSource } from './capture.ts';
import { stimulusPlayer } from './stimulus.ts';
import type { TargetScenario } from './target-scenario';
import { projectPanelFor } from './project-panel.ts';
import {
  TestProject,
  unitOf,
  type TestProjectDeps,
  type TestProjectJournal,
  type TestProjectPlan,
  type TestProjectReport,
} from './test-project.ts';
import type { TargetRunPublisher } from '../host/target-fixture.ts';
import { shapeTargetReport } from './fixture-report.ts';
import { runTargetTest, type TargetTestOptions, type TargetTestResult } from './target-test.ts';

/** Where a target test saved its takes and report: always set once the run ends, `error` when saving failed (the folder may still hold part). */
export interface TargetArtifacts {
  folder?: string;
  error?: string;
}

export interface EffectTargetTestOptions extends TargetTestOptions {
  binding: Pick<TargetBinding, 'check' | 'session' | 'beforeLeave' | 'target'>;
  capture: CaptureHost;
  source: CaptureSource;
  devices: Registry;
  /** Evaluates the scenario's `check` steps natively (`Host.dspQuality.checkTakes`). */
  checkTakes: CheckTakes;
  controls(deviceId: string): { trigger: number; sendEncoder: number } | undefined;
  playbackClock?: Clock;
  /** Where the scenario's `[stimulus]` notes go: the target's MIDI input (the emulator's `midi.usb.in`, or the host's MIDI port). */
  midi?: MidiSink;
  /** Saves the takes (partial ones too) and the report of every run that reached the target, even a failed one. */
  publish?: { port: TargetRunPublisher; onArtifacts(artifacts: TargetArtifacts): void };
  /** Sets up its own test project on the target and loads the original again afterwards (instead of a scratch project the user prepared). */
  project?: {
    plan: Omit<TestProjectPlan, 'module'>;
    journal: TestProjectJournal;
    /** What the user is asked to do while the flow waits for them (loading the original project on a device); undefined when the wait is over. */
    onNotice?: TestProjectDeps['onNotice'];
    /** Ends the wait for the user to load the original project; the journal stays and the restore can be made later. */
    cancelRestore?: AbortSignal;
  };
}

export type EffectTargetTestResult = TargetTestResult & {
  project?: TestProjectReport;
  target: { device: string; os: string; firmware: string | null; image: string | null; source: CaptureSource };
  restoration: { initial: number; observed?: number; error?: string };
};

export async function runEffectTargetTest(
  scenario: TargetScenario,
  options: EffectTargetTestOptions,
): Promise<EffectTargetTestResult> {
  const { binding, capture, source, devices, controls, signal, playbackClock, onStep, checkTakes, midi } = options;
  const leaving = new AbortController();
  const runSignal = signal ? AbortSignal.any([signal, leaving.signal]) : leaving.signal;
  const check = () => {
    runSignal.throwIfAborted();
    binding.check();
  };
  check();
  if (binding.target.kind !== (source.kind === 'usb' ? 'midi' : 'emulator'))
    throw new Error('The audio capture source must match the selected target.');

  const unbind = binding.beforeLeave(async () => {
    leaving.abort(new Error('The selected target changed.'));
    await work.catch(() => {});
  });
  let identity: { device: string; os: string } | undefined;
  let measured: EffectTargetTestResult | undefined;
  const work = Promise.resolve().then(async () => {
    check();
    const session = await binding.session();
    const info = await session.info();
    check();
    if (info.safe_mode) throw new Error('Start the digikit runtime in normal mode before running the test.');
    const profile = devices.devices.find(({ id }) => info.port === id || info.port.startsWith(id + '-'));
    const os = parseSoftwareVersion(await session.rpc(RPC_SOFTWARE_VERSION, undefined, 1500));
    check();
    const panel = profile && controls(profile.id);
    const word = profile?.fxSendWords?.[0];
    if (!profile || !os || os !== profile.acceptance?.firmware || word === undefined || !panel)
      throw new Error('Track 1 FX send observation is unavailable on this firmware.');
    if (!(await session.remoteState()).enabled) throw new Error('Enable Remote Control on the selected target.');

    identity = { device: profile.id, os };
    const key: ParameterKey = { kind: 'track.fxSend', scope: 'track', track: 1, word };
    const events = new RuntimeEvents(session, wallClock);
    const verify = async (guard = check) => {
      guard();
      const modules = await session.modules();
      guard();
      const effect = await sessionEffects({ modules: async () => modules })(scenario.module, 'send');
      const sendCount = modules
        .flatMap((module) => module.effects ?? [])
        .filter((effect) => effect.running === 2).length;
      if (sendCount !== 1) throw new Error('Prepare a scratch project with the selected effect as the only send.');
      return effect;
    };
    // Check the active route before arming observation or moving any control.
    const effect = await verify();
    const checkRoute = async (guard = check) => {
      if ((await verify(guard)).row !== effect.row) throw new Error('The active FX send row changed.');
    };
    const stimulus = scenario.stimulus ? stimulusPlayer(scenario.stimulus, profile.midi, midi) : undefined;
    const clock = playbackClock ?? session.clock;
    const measure = () =>
      withParameterObserver(session, events, key, async (raw, generation) => {
        const initial = sendValue(raw);
        const restoration: EffectTargetTestResult['restoration'] = { initial };
        const watch = watchSend(session, events, key, generation, panel.sendEncoder, clock);
        let requested = initial;
        let started = false;
        let result: TargetTestResult;
        try {
          result = await runTargetTest(
            scenario,
            {
              checkTakes,
              verifyEffect: async () => effect,
              setSend: async (_track, value) => {
                await checkRoute();
                started = true;
                const observed = await watch.set(value, check, runSignal);
                requested = value;
                return { observed, evidence: { track: 1, row: effect.row } };
              },
              capture: async (module) => {
                await checkRoute();
                if ((await watch.read()) !== requested)
                  throw new Error('The confirmed send amount changed before capture.');
                check();
                const take = await captureEffectTake(
                  binding,
                  capture,
                  source,
                  module,
                  () => panel.trigger,
                  runSignal,
                  playbackClock,
                  stimulus,
                );
                check();
                if ((await watch.read()) !== requested)
                  throw new Error('The confirmed send amount changed during capture.');
                if (take.fw_id !== info.fw_id || take.image_id !== info.image_id || take.row !== effect.row)
                  throw new Error('The running firmware or FX row changed during the target test.');
                return take;
              },
            },
            { signal: runSignal, onStep },
          );
        } finally {
          if (started) {
            try {
              // Never send the restoration turn once the old target has begun leaving.
              await checkRoute(binding.check);
              const current = await watch.read();
              if (current !== initial) {
                const restore = watchSend(session, events, key, generation, panel.sendEncoder, session.clock);
                restoration.observed = await restore.set(initial, binding.check, leaving.signal);
              } else {
                restoration.observed = current;
              }
            } catch (cause) {
              restoration.error = cause instanceof Error ? cause.message : String(cause);
            }
          }
        }
        return (measured = {
          ...result,
          outcome: restoration.error ? 'fail' : result.outcome,
          target: { device: profile.id, os, firmware: info.fw_id, image: info.image_id, source },
          restoration,
        });
      });
    if (!options.project) return measure();
    // The route is device-wide: the effect verified above is the one the new project runs.
    const projectPanel = await projectPanelFor(session, profile, runSignal);
    const project = new TestProject(
      {
        session,
        panel: projectPanel,
        restorePanel: projectPanel.withSignal(
          options.project.cancelRestore
            ? AbortSignal.any([leaving.signal, options.project.cancelRestore])
            : leaving.signal,
        ),
        journal: options.project.journal,
        device: { id: profile.id, identity: `${info.fw_id}/${info.image_id}`, unit: unitOf(info) },
        // Workbench loads the original itself; only on a device does a refusal fall back to asking the user (the emulator's failure is the error).
        onNotice: binding.target.kind === 'emulator' ? undefined : options.project.onNotice,
      },
      { ...options.project.plan, module: scenario.module },
    );
    let result: EffectTargetTestResult | undefined;
    let failure: unknown;
    try {
      await project.setup();
      await projectPanel.openTrackSendPage();
      result = await measure();
    } catch (cause) {
      failure = cause;
    }
    await project.restore();
    await projectPanel.close().catch(() => {});
    const { restoration: restored } = project.report;
    if (failure) {
      const reason = failure instanceof Error ? failure.message : String(failure);
      throw restored.outcome === 'fail'
        ? new Error(`${reason} The original project was not restored. ${restored.error}`)
        : failure;
    }
    return { ...result!, outcome: restored.outcome === 'fail' ? 'fail' : result!.outcome, project: project.report };
  });
  let result: EffectTargetTestResult | undefined;
  let failure: unknown;
  try {
    result = await work;
  } catch (cause) {
    failure = cause;
  } finally {
    unbind();
  }
  if (options.publish && identity) {
    const reason = failure instanceof Error ? failure.message : String(failure);
    const report: TargetTestResult & { error?: string } = result ?? {
      ...(measured ?? { schema: 'dk.target-test/1', module: scenario.module, name: scenario.name, steps: [] }),
      outcome: 'fail',
      error: reason,
    };
    const document = { target: identity, ...report };
    options.publish.onArtifacts(await publishRun(options.publish.port, scenario.module, identity, document));
  }
  if (failure) throw failure;
  return result!;
}

async function publishRun(
  port: TargetRunPublisher,
  module: string,
  { device }: { device: string },
  report: Parameters<typeof shapeTargetReport>[0],
): Promise<TargetArtifacts> {
  const artifacts: TargetArtifacts = {};
  try {
    const { run, folder } = await port.reserveRun(module, device);
    artifacts.folder = folder;
    const { files, json } = shapeTargetReport(report);
    for (const { name, pcm } of files) await port.publishTake(run, name, pcm);
    await port.publishReport(run, json);
  } catch (cause) {
    artifacts.error = `Could not save the target test artifacts. ${cause instanceof Error ? cause.message : String(cause)}`;
  }
  return artifacts;
}

function sendValue(raw: number): number {
  const amount = raw >> 8;
  if (amount < 0 || amount > 127) throw new Error('The observed Sound word is outside the FX send range.');
  return amount;
}

function watchSend(
  session: Pick<DkSession, 'parameterObserver' | 'remoteTurnOnce'>,
  events: Pick<RuntimeEvents, 'tryUntil'>,
  key: ParameterKey,
  generation: number,
  encoder: number,
  clock: Clock,
) {
  const readRaw = async () => {
    const current = await session.parameterObserver();
    if (current.generation !== generation || current.value === undefined)
      throw new Error('FX send observation stopped. Recheck the selected target.');
    return current.value;
  };

  return {
    read: async () => sendValue(await readRaw()),
    async set(value: number, check: () => void, signal: AbortSignal): Promise<number> {
      let raw = await readRaw();
      let observed = sendValue(raw);
      let stationary = 0;
      for (let turn = 0; turn < 64 && observed !== value; turn++) {
        check();
        const delta = value - observed;
        const direction = Math.sign(delta);
        // Some firmware accumulates small encoder events before publishing a change.
        const maximum = turn === 0 ? 8 : 24;
        const step = Math.max(2 ** stationary, Math.min(maximum, Math.abs(delta) * 4));
        const detents = direction * step;
        const accepted = await session.remoteTurnOnce(encoder, detents, { signal, ms: 2000 });
        if (accepted !== 0) {
          await events.tryUntil(
            'VALUE_CHANGED',
            (event) => {
              check();
              return matchesParameterChange(
                event,
                key,
                generation,
                (next, old) => old === raw && Math.sign(next - old) === direction,
              );
            },
            { withinMs: 500 },
          );
        }
        await waitClock(clock, 75, { hangMs: 4_000 });
        check();
        const next = await readRaw();
        stationary = next === raw && accepted !== 0 ? stationary + 1 : 0;
        if (stationary === 4)
          throw new Error('Encoder A did not change the observed send. Check Track 1 and the FX send page.');
        raw = next;
        observed = sendValue(raw);
      }
      if (observed !== value) throw new Error(`FX send reached ${observed}, expected ${value}.`);
      return observed;
    },
  };
}
