import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import type { WorkbenchRegistry as Registry } from '../../packages/workbench-core/src/data/workbench-devices.ts';
import type { DkSession, EmuRpcCall } from '../../packages/dk-session/src/index.ts';
import { parseWave } from '../../packages/sharc-rig-kit/src/wave.ts';
import type { CaptureHost, CaptureSource } from '../../packages/workbench-core/src/audition/capture.ts';
import { runEffectTargetTest } from '../../packages/workbench-core/src/audition/effect-target-test.ts';
import { parseTargetScenario } from '../../packages/workbench-core/src/audition/target-scenario.ts';
import {
  fixturePanelControls,
  type FixturePanelSource,
} from '../../packages/workbench-core/src/audition/fixture-panel.ts';
import { shapeTargetReport } from '../../packages/workbench-core/src/audition/fixture-report.ts';
import { stereoPcmWav } from '../../packages/workbench-core/src/audition/wav.ts';
import type { CheckTakes } from '../../packages/workbench-core/src/host/target-fixture.ts';
import type { Target } from '../../packages/workbench-core/src/transfer/target.ts';
import { emulatorAudio, usbAudio } from './reference_capture.ts';

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

interface Command {
  script: string;
  out: string;
  format?: string;
  progress?: boolean;
  root: string;
  devices: Registry;
  target: Exclude<Target, { kind: 'none' }>;
  audioInput?: string;
  audioBin: string;
  /** The native checks (`Host.dspQuality.checkTakes`). */
  checkTakes: CheckTakes;
  connect(): Promise<{ session: DkSession; call?: EmuRpcCall; close(): Promise<void> }>;
}

export function panelControls(root: string, devices: Registry, deviceId: string) {
  const device = devices.devices.find(({ id }) => id === deviceId);
  if (!device) return;
  const file = path.join(root, 'packages/workbench-core/src/data/faceplates', device.stem + '.toml');
  if (!existsSync(file)) return;
  return fixturePanelControls(parseToml(readFileSync(file, 'utf8')).controls as unknown as FixturePanelSource);
}

/** Adapt the reference recorder's playback callback to the shared runner's start and finish calls. */
export function captureHost(record: ReturnType<typeof usbAudio>, temp: string): CaptureHost {
  const cancelled = new Error('Capture cancelled.');
  let next = 0;
  let active:
    { id: number; file: string; stop: (cancel: boolean) => void; recorded: ReturnType<typeof record> } | undefined;
  return {
    async start() {
      if (active) throw new Error('An audio capture is already running.');
      const id = ++next;
      const file = path.join(temp, id + '.wav');
      const ready = Promise.withResolvers<void>();
      const playback = Promise.withResolvers<void>();
      const recorded = record(file, () => {
        ready.resolve();
        return playback.promise;
      });
      active = {
        id,
        file,
        stop: (cancel) => (cancel ? playback.reject(cancelled) : playback.resolve()),
        recorded,
      };
      void recorded.catch(ready.reject);
      try {
        await ready.promise;
        return id;
      } catch (error) {
        active = undefined;
        throw error;
      }
    },
    async finish(id, cancel) {
      if (active?.id !== id) throw new Error('No matching audio capture.');
      const { file, stop, recorded } = active;
      stop(cancel);
      try {
        await recorded;
        if (cancel) return new ArrayBuffer(0);
        const wave = parseWave(readFileSync(file));
        if (wave.rate !== 48_000 || wave.channels !== 2) throw new Error('Expected 48 kHz stereo capture.');
        const pcm = new ArrayBuffer(wave.samples.length * 4);
        const samples = new DataView(pcm);
        wave.samples.forEach((sample, index) => samples.setFloat32(index * 4, sample, true));
        return pcm;
      } catch (error) {
        if (error === cancelled) return new ArrayBuffer(0);
        throw error;
      } finally {
        active = undefined;
        rmSync(file, { force: true });
      }
    },
  };
}

export function saveResult(dir: string, result: Parameters<typeof shapeTargetReport>[0]) {
  const { files, json } = shapeTargetReport(result);
  for (const { file, pcm, sampleRate } of files) {
    writeFileSync(path.join(dir, file), stereoPcmWav(pcm, sampleRate), { flag: 'wx' });
  }
  const file = path.join(dir, 'target-test.json');
  writeFileSync(file, json + '\n', { flag: 'wx' });
  return { file, json };
}

export async function targetTestCommand({
  script,
  out,
  format,
  progress,
  root,
  devices,
  target,
  audioInput,
  audioBin,
  checkTakes,
  connect,
}: Command) {
  let reservation: string | undefined;
  const abort = new AbortController();
  const interrupt = () => abort.abort(new Error('Target test interrupted.'));
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  try {
    const scenario = parseTargetScenario(readFileSync(script, 'utf8'));
    const source: CaptureSource =
      target.kind === 'emulator' ? { kind: 'emulator', session: 0 } : { kind: 'usb', input: audioInput!.trim() };
    const usb = source.kind === 'usb' ? usbAudio(audioBin, source.input) : undefined;

    const dir = path.resolve(out);
    // Claim a new directory once, before sending panel inputs.
    mkdirSync(path.dirname(dir), { recursive: true });
    mkdirSync(dir);
    reservation = dir;
    const link = await connect();
    let temp: string | undefined;
    try {
      abort.signal.throwIfAborted();
      if (target.kind === 'emulator') {
        if (!link.call) throw new Error('The emulator connection has no control socket.');
        if ((await link.call<{ mode: string }>('status')).mode !== 'free')
          throw new Error('Resume the emulator before recording.');
      }
      temp = mkdtempSync(path.join(tmpdir(), 'digikit-target-test-'));
      const capture = captureHost(usb ?? emulatorAudio(link.call!), temp);
      const result = await runEffectTargetTest(scenario, {
        binding: {
          target,
          // A CLI invocation owns one link until the runner has released its controls and capture.
          check: () => {},
          beforeLeave: () => () => true,
          session: async () => link.session,
        },
        capture,
        source,
        devices,
        checkTakes,
        controls: (deviceId) => panelControls(root, devices, deviceId),
        signal: abort.signal,
        onStep: progress
          ? (step) => {
              console.error(
                `Step ${step.index} ${step.step.action}: ${step.outcome.toUpperCase()}${step.error ? ' · ' + step.error : ''}`,
              );
            }
          : undefined,
      });
      const { file, json } = saveResult(dir, result);
      console.log(format === 'json' ? json : `${result.module} ${result.name}: ${result.outcome}\n${file}`);
      return result.outcome === 'pass' ? 0 : 1;
    } finally {
      try {
        await link.close();
      } finally {
        if (temp) rmSync(temp, { recursive: true, force: true });
      }
    }
  } catch (error) {
    if (reservation) {
      try {
        rmdirSync(reservation); // Release an unused output directory and preserve any capture evidence.
      } catch {}
    }
    console.error('wb: ' + message(error));
    return 1;
  } finally {
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
  }
}
