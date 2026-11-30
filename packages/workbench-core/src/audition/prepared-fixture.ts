import type { WorkbenchRecord as DeviceRecord, WorkbenchRegistry as Registry } from '../data/workbench-devices';
import type { CheckTakes } from '../host/target-fixture.ts';
import { RuntimeEvents, waitClock, type DkSession, type MidiSink } from '@digi/dk-session';
import { sessionEffects } from '../calibration/effects.ts';
import { sessionSetup } from '../calibration/rigsetup.ts';
import type { CaptureHost, CaptureSource, EffectTake } from './capture.ts';
import { runEffectTargetTest, type EffectTargetTestResult } from './effect-target-test.ts';
import { defaultSendScenario, defaultTargetChecks, type TargetScenario, type TargetTake } from './target-scenario.ts';
import type { FixturePanel } from './fixture-panel.ts';
import { endEvent, projectPanelFor, slotOf } from './project-panel.ts';
import { fileBackedSamples } from './sample-pool.ts';
import { stimulusPlayer, type StimulusPlayer } from './stimulus.ts';
import {
  memoryJournal,
  TestProject,
  unitOf,
  type StageRunner,
  type TestProjectJournal,
  type TestProjectReport,
} from './test-project.ts';

export const PREPARED_FIXTURE_PROBE = 'test/sine';

export interface PreparedFixtureSession {
  session: DkSession;
  capture: CaptureHost;
  source: Extract<CaptureSource, { kind: 'emulator' }>;
  button(code: number, down: boolean): Promise<unknown>;
  /** The target's MIDI input, for a scenario's `[stimulus]`. */
  midi: MidiSink;
  /** The OLED frame, for a failure diagnostic. */
  framebuffer?(): Promise<Uint8Array | undefined>;
}

export interface PreparedFixtureOptions {
  devices: Registry;
  device: string;
  module: string;
  kind: 'fx' | 'machine';
  samplePool: boolean;
  panel: FixturePanel;
  /** The machine that plays the probe takes (`PREPARED_FIXTURE_PROBE` when absent): a scenario with a `[stimulus]` needs one that sustains. */
  probe?: string;
  scenario?: () => TargetScenario;
  /** Evaluates the checks of the scenario, or the default ones, on the takes (the native `dsp-quality`). */
  checkTakes: CheckTakes;
  signal: AbortSignal;
  onProgress?: (line: string) => void;
  withSession<T>(phase: 'selected' | 'baseline', run: (link: PreparedFixtureSession) => Promise<T>): Promise<T>;
  /**
   * Rehearse the USB project flow on the private card (it carries digikit/remote and the module that brings in the project service, `projectCarrier`): the fresh boot project is saved in slot 1 as the
   * original, then the test project is created and, after the test, discarded when the original is loaded again; with `testSlot` (0-based) it is saved there and kept.
   */
  project?: { testSlot?: number; journal?: TestProjectJournal; projectCarrier: string };
  stageSamplePool?: (session: DkSession) => Promise<object>;
  /** Called inside the phase, before it closes, when the phase fails or its send test fails (for example to keep the screen). Errors are ignored. */
  onFailure?: (link: PreparedFixtureSession, phase: 'selected' | 'baseline') => Promise<void>;
}

interface PreparedFixtureStep {
  index: number;
  step: { action: string };
  outcome: 'pass' | 'fail';
  evidence?: object;
  error?: string;
}

type NoteTake = Pick<EffectTake, 'pcm' | 'sampleRate'>;

export interface PreparedFixtureReport {
  schema: 'dk.target-test/1';
  module: string;
  name: string;
  outcome: 'pass' | 'fail';
  fixture: 'prepared-emulator';
  target: { device: string; os: string } | EffectTargetTestResult['target'];
  steps: PreparedFixtureStep[];
  takes?: Partial<Record<TargetTake, NoteTake | EffectTake>>;
  restoration?: EffectTargetTestResult['restoration'];
  project?: TestProjectReport;
  error?: string;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

async function setMachine(session: DkSession, machine: string) {
  const events = new RuntimeEvents(session, session.clock);
  await events.listen();
  await sessionSetup(session, events, session.clock)('machine', 1, machine);
  return { track: 1, machine };
}

async function captureNote(
  link: PreparedFixtureSession,
  trigger: number,
  signal: AbortSignal,
  stimulus?: StimulusPlayer,
): Promise<NoteTake> {
  const { capture, session, source } = link;
  const wait = async (ms: number) => {
    signal.throwIfAborted();
    await waitClock(session.clock, ms, { hangMs: 20_000 });
    signal.throwIfAborted();
  };
  await stimulus?.prepare();
  const id = await capture.start(source);
  let complete = false;
  try {
    await wait(180);
    if (stimulus) {
      await stimulus.play(wait);
    } else {
      try {
        await link.button(trigger, true);
        await wait(150);
      } finally {
        await link.button(trigger, false);
      }
      await wait(1450);
    }
    complete = true;
  } finally {
    // Best effort: the failure that stopped the take is the one to report.
    if (!complete) await capture.finish(id, true).catch(() => {});
  }
  return { pcm: await capture.finish(id, false), sampleRate: 48_000 };
}

/** The fixture-only part of the project flow: the fresh boot project becomes the original in slot 1, then the test project is made. */
async function startProject(
  link: PreparedFixtureSession,
  info: { fw_id?: string | null; image_id?: string | null; card_sectors?: number | null },
  project: NonNullable<PreparedFixtureOptions['project']>,
  configure: () => Promise<object>,
  context: {
    profile: DeviceRecord;
    module: string;
    signal: AbortSignal;
    step: StageRunner;
    report: PreparedFixtureReport;
  },
) {
  const { profile, module, signal, step, report } = context;
  const panel = await projectPanelFor(link.session, profile, signal);
  // The fresh boot project becomes the user's original: saved in slot 1, which makes it the device's current project.
  await step('project-save-original', async () => ({ slot: slotOf(endEvent(await panel.saveAs(0))) }));
  const test = new TestProject(
    {
      session: link.session,
      panel,
      restorePanel: panel.withSignal(undefined),
      journal: project.journal ?? memoryJournal(),
      device: { id: profile.id, identity: `${info.fw_id}/${info.image_id}`, unit: unitOf(info) },
      stage: step,
    },
    {
      module,
      testSlot: project.testSlot,
      keep: project.testSlot !== undefined,
      saveApproved: true,
      projectCarrier: project.projectCarrier,
    },
  );
  report.project = test.report;
  try {
    await test.setup(async () => void (await configure()));
  } catch (error) {
    await test.restore();
    await panel.close().catch(() => {});
    throw error;
  }
  return {
    async restore(): Promise<string | undefined> {
      await test.restore();
      await panel.close().catch(() => {});
      const { restoration } = test.report;
      return restoration.outcome === 'fail' ? `The original project was not restored. ${restoration.error}` : undefined;
    },
  };
}

export async function runPreparedFixture(options: PreparedFixtureOptions): Promise<PreparedFixtureReport> {
  const { devices, device, module, kind, samplePool, panel, signal, onProgress, stageSamplePool } = options;
  const probe = options.probe ?? PREPARED_FIXTURE_PROBE;
  const profile = devices.devices.find(({ id }) => id === device);
  if (!profile?.acceptance?.readyDir)
    throw new Error('Select a device with an acceptance firmware profile and a ready snapshot.');
  const os = profile.acceptance.firmware;
  const takes: Partial<Record<TargetTake, NoteTake>> = {};
  const result: PreparedFixtureReport = {
    schema: 'dk.target-test/1',
    module,
    name: 'Prepared emulator fixture',
    outcome: 'pass',
    fixture: 'prepared-emulator',
    target: { device, os },
    steps: [],
    takes,
  };

  async function step<T extends object>(
    action: string,
    run: (report: PreparedFixtureStep) => Promise<T>,
    evidence = true,
  ) {
    signal.throwIfAborted();
    onProgress?.(`${action}…`);
    const report: PreparedFixtureStep = { index: result.steps.length + 1, step: { action }, outcome: 'pass' };
    result.steps.push(report);
    try {
      const value = await run(report);
      if (evidence) report.evidence = value;
      onProgress?.(`${action} PASS`);
      return value;
    } catch (error) {
      report.outcome = 'fail';
      report.error = message(error);
      onProgress?.(`${action} FAIL · ${report.error}`);
      throw error;
    }
  }

  let send: EffectTargetTestResult | undefined;
  let scenario: TargetScenario | undefined;
  const stimulusOf = (link: PreparedFixtureSession) =>
    scenario?.stimulus ? stimulusPlayer(scenario.stimulus, profile.midi, link.midi) : undefined;
  const diagnose = async (link: PreparedFixtureSession, phase: 'selected' | 'baseline') => {
    try {
      await options.onFailure?.(link, phase);
    } catch {}
  };
  const withSession = <T>(phase: 'selected' | 'baseline', run: (link: PreparedFixtureSession) => Promise<T>) =>
    options.withSession(phase, async (link) => {
      try {
        const value = await run(link);
        if (send?.outcome === 'fail') await diagnose(link, phase);
        return value;
      } catch (error) {
        await diagnose(link, phase);
        throw error;
      }
    });
  try {
    if (kind === 'fx') scenario = options.scenario?.() ?? defaultSendScenario(module);
    if (scenario && scenario.module !== module) throw new Error('The target scenario names a different module.');
    onProgress?.(`Booting a private ${device} ${os} fixture`);
    const needsMasterBaseline = await withSession('selected', async (link) => {
      const { session } = link;
      const info = await session.info();
      if (info.safe_mode) throw new Error('The fixture boot entered safe mode.');
      const prepareProbe = () => step('prepare-probe-machine', () => setMachine(session, probe));
      const flow =
        options.project &&
        (await startProject(link, info, options.project, prepareProbe, {
          profile,
          module,
          signal,
          step,
          report: result,
        }));
      if (!flow) await prepareProbe();
      let failed = false;
      try {
        const take = (takeKind: TargetTake) =>
          step(`capture-${takeKind}`, () => captureNote(link, panel.trigger, signal, stimulusOf(link)), false);
        if (kind === 'machine') {
          takes.dry = await take('dry');
          await step('select-machine', () => setMachine(session, module));
          if (samplePool) {
            if (!fileBackedSamples(profile.storage?.samples)) throw new Error('No compatible sample pool backend.');
            if (!stageSamplePool) throw new Error('No sample pool fixture is available.');
            await step('prepare-sample-pool', () => stageSamplePool(session));
          }
          takes.wet = await take('wet');
          return false;
        }
        const effect = await step('verify-effect-route', () => sessionEffects(session)(module, 'default'));
        if (effect.route === 'master') {
          takes.wet = await take('wet');
          return true;
        }
        await step('open-track-send-page', async () => {
          if (panel.amp === undefined || panel.fx === undefined)
            throw new Error('The fixture panel needs AMP and FX keys.');
          for (const key of [panel.amp, panel.fx, panel.fx]) {
            signal.throwIfAborted();
            await link.button(key, true);
            try {
              await waitClock(session.clock, 20, { hangMs: 20_000 });
            } finally {
              await link.button(key, false);
            }
            await waitClock(session.clock, 350, { hangMs: 20_000 });
          }
          return { track: 1 };
        });
        send = await runEffectTargetTest(scenario!, {
          binding: {
            target: { kind: 'emulator' },
            check: () => {},
            beforeLeave: () => () => true,
            session: async () => session,
          },
          capture: link.capture,
          source: link.source,
          devices,
          checkTakes: options.checkTakes,
          controls: () => panel,
          midi: link.midi,
          signal,
          onStep: ({ step, outcome, error }) =>
            onProgress?.(`${step.action} ${outcome.toUpperCase()}${error ? ' · ' + error : ''}`),
        });
        return false;
      } catch (error) {
        failed = true;
        throw error;
      } finally {
        // The original project is loaded again whatever happened; a restoration that fails is a failure of the run.
        const lost = await flow?.restore();
        // oxlint-disable-next-line no-unsafe-finally -- only a clean run reports the restoration; a failed one keeps its own error
        if (lost && !failed) throw new Error(lost);
      }
    });

    if (needsMasterBaseline) {
      onProgress?.(`Booting a private ${device} baseline fixture`);
      await withSession('baseline', async (link) => {
        await step('prepare-baseline-machine', () => setMachine(link.session, probe));
        takes.dry = await step('capture-dry', () => captureNote(link, panel.trigger, signal, stimulusOf(link)), false);
      });
    }

    if (!send) {
      const { dry, wet } = takes;
      if (!dry || !wet) throw new Error('The target fixture did not complete both captures.');
      let failure: string | undefined;
      for (const { action: _action, ...spec } of defaultTargetChecks(kind === 'fx')) {
        // Every default check reports; the first failure ends the run after the last.
        await step(`check-${spec.kind}-${spec.take}`, async (report) => {
          const [outcome] = await options.checkTakes([spec], { dry, wet });
          if (!outcome) throw new Error('The check returned no result.');
          report.evidence = outcome.evidence;
          if (!outcome.pass) throw new Error(outcome.error ?? 'The check failed.');
          return outcome.evidence;
        }).catch((error) => (failure ??= message(error)));
      }
      if (failure !== undefined) throw new Error(failure);
    }
  } catch (error) {
    result.outcome = 'fail';
    result.error = message(error);
    onProgress?.(result.error);
  }

  return send
    ? {
        ...result,
        ...send,
        outcome: result.error ? result.outcome : send.outcome,
        steps: [...result.steps, ...send.steps.map((step) => ({ ...step, index: step.index + result.steps.length }))],
      }
    : result;
}
