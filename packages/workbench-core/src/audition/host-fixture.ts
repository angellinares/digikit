import type { WorkbenchRegistry as Registry } from '../data/workbench-devices';
import { DkSession, emulatedClock, emulatedProbe, emuMidiSink } from '@digi/dk-session';
import { EmuUsbTransport } from '../host/emu-transport.ts';
import type {
  FixtureRpcMethod,
  FixturePhase,
  TargetFixtureHost,
  TargetFixtureOutcome,
} from '../host/target-fixture.ts';
import type { CaptureHost } from './capture.ts';
import { fixturePanelControls, type FixturePanelSource } from './fixture-panel.ts';
import { shapeTargetReport } from './fixture-report.ts';
import { runPreparedFixture, type PreparedFixtureReport } from './prepared-fixture.ts';
import { fileBackedSamples, stageSamplePool } from './sample-pool.ts';
import { defaultSendScenario, parseTargetScenario } from './target-scenario.ts';

/** The whole workload: two boots at most, each with a cold start, plus captures. */
export const HOST_FIXTURE_LIMIT_MS = 13 * 60_000;
const SESSION_TIMEOUT_MS = 60_000;
const DETAIL_LIMIT = 2000;

export interface HostFixtureOptions {
  port: TargetFixtureHost;
  devices: Registry;
  /** The faceplate of a device, for the panel keys the fixture presses. */
  panel(device: string): FixturePanelSource | undefined;
  module: string;
  device: string;
  /** Rehearse the project flow of the USB target test on the private card: the 0-based slot the test project is saved in. */
  project?: { testSlot?: number };
  signal?: AbortSignal;
  onProgress?: (line: string) => void;
  /** `dksample.wasm`, read only for a module that needs the sample pool. */
  sampleWasm(): Promise<ArrayBuffer>;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

function outcomeDetail(report: PreparedFixtureReport): string | undefined {
  const text = report.error ?? report.restoration?.error ?? report.steps.find((step) => step.outcome === 'fail')?.error;
  return text?.slice(0, DETAIL_LIMIT);
}

/** Run a prepared target fixture on a private native emulator and publish its takes and report into the run's folder. */
export async function runHostFixture(options: HostFixtureOptions): Promise<TargetFixtureOutcome> {
  const { port, devices, module, device, onProgress } = options;
  const prepared = await port.prepare(module, device, { projectFlow: options.project !== undefined });
  const { run } = prepared;

  const stop = new AbortController();
  const cancel = () => stop.abort(new Error('Target fixture cancelled.'));
  if (options.signal?.aborted) cancel();
  else options.signal?.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(
    () => stop.abort(new Error(`Target fixture timed out after ${HOST_FIXTURE_LIMIT_MS / 60_000} minutes.`)),
    HOST_FIXTURE_LIMIT_MS,
  );
  const signal = stop.signal;

  let report: PreparedFixtureReport | undefined;
  let publishError: string | undefined;
  let folder = prepared.folder;
  try {
    try {
      const profile = devices.devices.find(({ id }) => id === device);
      const panel = fixturePanelControls(options.panel(device));
      if (!panel) throw new Error('This device has no compatible test panel controls.');
      const storage = fileBackedSamples(profile?.storage?.samples);
      const { projectCarrier } = prepared;
      if (options.project && !projectCarrier)
        throw new Error('The fixture card carries no module for the project service.');
      report = await runPreparedFixture({
        devices,
        device,
        module,
        kind: prepared.kind,
        samplePool: prepared.samplePool,
        probe: prepared.probe,
        project: options.project && { ...options.project, projectCarrier: projectCarrier! },
        panel,
        checkTakes: port.checkTakes,
        scenario: () => (prepared.sendScript ? parseTargetScenario(prepared.sendScript) : defaultSendScenario(module)),
        signal,
        onProgress,
        onFailure: async () => {
          // best effort: a missing screen never masks the failure it documents
          await port.publishScreen(run).catch(() => {});
        },
        withSession: async (phase: FixturePhase, use) => {
          try {
            await abortable(port.open(run, phase), signal);
            const call = <T>(method: string, params?: Record<string, unknown>) =>
              port.rpc<T>(run, method as FixtureRpcMethod, params);
            const clock = emulatedClock(() => call('status'));
            const session = new DkSession(new EmuUsbTransport({ call }), {
              timeoutMs: SESSION_TIMEOUT_MS,
              clock,
              emulatedProbe: emulatedProbe(clock),
            });
            const capture: CaptureHost = {
              start: () => port.captureStart(run),
              finish: (id, discard) => port.captureFinish(run, id, discard),
            };
            try {
              return await use({
                session,
                capture,
                source: { kind: 'emulator', session: 0 },
                button: (code, down) => call('input.button', { code, down }),
                midi: emuMidiSink(call),
              });
            } finally {
              session.cancelPending();
            }
          } finally {
            await port.close(run).catch(() => {});
          }
        },
        stageSamplePool:
          storage !== undefined
            ? async (session) => stageSamplePool({ wasm: await options.sampleWasm(), session, storage, signal })
            : undefined,
      });
    } catch (error) {
      report = {
        schema: 'dk.target-test/1',
        module,
        name: 'Prepared emulator fixture',
        outcome: 'fail',
        fixture: 'prepared-emulator',
        target: { device, os: prepared.os },
        steps: [],
        error: message(signal.aborted ? signal.reason : error),
      };
    }
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', cancel);
    try {
      if (report) {
        const { files, json } = shapeTargetReport(report);
        for (const { name, pcm } of files) await port.publishTake(run, name, pcm);
        await port.publishReport(run, json);
      }
    } catch (error) {
      publishError = `Could not save the fixture artifacts. ${message(error)}`;
    }
    await port.close(run).catch(() => {});
    try {
      folder = (await port.release(run)).folder;
    } catch (error) {
      publishError ??= `Could not release the fixture run. ${message(error)}`;
    }
  }

  if (!report) throw new Error('The target fixture produced no report.');
  const failed = report.outcome === 'fail' || publishError !== undefined;
  return {
    folder,
    outcome: failed ? 'fail' : 'pass',
    detail: failed ? [outcomeDetail(report), publishError].filter(Boolean).join(' ') || null : null,
  };
}
