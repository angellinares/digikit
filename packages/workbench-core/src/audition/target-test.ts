import type { CaptureSource, EffectTake } from './capture.ts';
import {
  validateTargetScenario,
  type CheckAudio,
  type TargetScenario,
  type TargetStep,
  type TargetTake,
} from './target-scenario.ts';

type Evidence = Record<string, unknown>;

export interface TargetTestOperations {
  verifyEffect(module: string): Promise<{ route?: string; row: number; module?: string }>;
  setSend(track: 1, value: number): Promise<{ observed: number; evidence?: Evidence }>;
  capture(module: string): Promise<EffectTake>;
}

export interface TargetTestStepResult {
  /** The 1-based position in the scenario. */
  index: number;
  step: TargetStep;
  outcome: 'pass' | 'fail';
  evidence?: Evidence;
  error?: string;
}

export interface TargetTestResult {
  schema: 'dk.target-test/1';
  module: string;
  name: string;
  outcome: 'pass' | 'fail';
  steps: TargetTestStepResult[];
  takes?: Partial<Record<TargetTake, EffectTake>>;
}

export interface TargetTestOptions {
  signal?: AbortSignal;
  onStep?(result: TargetTestStepResult): void;
}

function sameSource(first: CaptureSource, second: CaptureSource): boolean {
  return first.kind === 'usb'
    ? second.kind === 'usb' && second.input === first.input
    : second.kind === 'emulator' && second.session === first.session;
}

type Envelope = [number, number];

const WINDOW_MS = 10;
const HOP_MS = 2;
const CAPTURE_JITTER_MS = 100;

function measure(take: Pick<EffectTake, 'pcm' | 'sampleRate'>): { peak: number; envelope: Envelope[] } {
  const pcm = new DataView(take.pcm);
  if (take.sampleRate !== 48_000 || !pcm.byteLength || pcm.byteLength % 8 !== 0) {
    throw new Error('Expected a nonempty 48 kHz stereo PCM capture.');
  }

  const frames = pcm.byteLength / 8;
  const window = (take.sampleRate * WINDOW_MS) / 1000;
  const hop = (take.sampleRate * HOP_MS) / 1000;
  const envelope: Envelope[] = [];
  let peak = 0;
  let leftEnergy = 0;
  let rightEnergy = 0;
  for (let frame = 0; frame < frames + window - hop; frame++) {
    if (frame < frames) {
      const left = pcm.getFloat32(frame * 8, true);
      const right = pcm.getFloat32(frame * 8 + 4, true);
      if (!Number.isFinite(left) || !Number.isFinite(right)) {
        throw new Error('Capture contains a non-finite PCM sample.');
      }
      peak = Math.max(peak, Math.abs(left), Math.abs(right));
      leftEnergy += left * left;
      rightEnergy += right * right;
    }
    if (frame >= window) {
      leftEnergy -= pcm.getFloat32((frame - window) * 8, true) ** 2;
      rightEnergy -= pcm.getFloat32((frame - window) * 8 + 4, true) ** 2;
    }
    if ((frame + 1) % hop === 0) {
      envelope.push([Math.sqrt(Math.max(0, leftEnergy) / window), Math.sqrt(Math.max(0, rightEnergy) / window)]);
    }
  }
  return { peak, envelope };
}

/** Compare stereo RMS envelopes while allowing up to 100 ms of capture start jitter. */
function envelopeDifference(dry: Envelope[], wet: Envelope[]): number {
  const silence: Envelope = [0, 0];
  let leastEnergy = Infinity;
  const shifts = CAPTURE_JITTER_MS / HOP_MS;
  for (let shift = -shifts; shift <= shifts; shift++) {
    let energy = 0;
    for (let i = Math.min(0, shift); i < Math.max(dry.length, wet.length + shift); i++) {
      const [dryLeft, dryRight] = dry[i] ?? silence;
      const [wetLeft, wetRight] = wet[i - shift] ?? silence;
      energy += (dryLeft - wetLeft) ** 2 + (dryRight - wetRight) ** 2;
    }
    leastEnergy = Math.min(leastEnergy, energy);
  }
  return Math.sqrt(leastEnergy / (2 * Math.max(dry.length, wet.length)));
}

function dbfs(amplitude: number): number | null {
  return amplitude === 0 ? null : 20 * Math.log10(amplitude);
}

function checkLevels(
  step: CheckAudio,
  dry: ReturnType<typeof measure>,
  wet: ReturnType<typeof measure>,
  compare = true,
) {
  const dryPeak = dbfs(dry.peak);
  const wetPeak = dbfs(wet.peak);
  const difference = dbfs(envelopeDifference(dry.envelope, wet.envelope));
  const evidence = { dry_peak_dbfs: dryPeak, wet_peak_dbfs: wetPeak, difference_dbfs: difference };
  for (const [label, peak] of [
    ['Dry', dryPeak],
    ['Wet', wetPeak],
  ] as const) {
    if (peak === null || peak < step.min_peak_dbfs || peak > step.max_peak_dbfs) {
      return { evidence, error: `${label} peak is outside ${step.min_peak_dbfs} to ${step.max_peak_dbfs} dBFS.` };
    }
  }
  if (compare && (difference === null || difference < step.min_difference_db)) {
    return { evidence, error: `Dry/wet difference is below ${step.min_difference_db} dBFS.` };
  }
  return { evidence };
}

/** Evaluate a prepared fixture capture with the same measurements as a selected-target script. */
export function checkFixtureAudio(
  bounds: CheckAudio,
  dry: Pick<EffectTake, 'pcm' | 'sampleRate'>,
  wet: Pick<EffectTake, 'pcm' | 'sampleRate'>,
  requireDifference: boolean,
) {
  return checkLevels(bounds, measure(dry), measure(wet), requireDifference);
}

export async function runTargetTest(
  input: TargetScenario,
  operations: TargetTestOperations,
  options: TargetTestOptions = {},
): Promise<TargetTestResult> {
  const { name, module, steps } = validateTargetScenario(input);
  const result: TargetTestResult = { schema: 'dk.target-test/1', module, name, outcome: 'pass', steps: [] };
  const captures: Partial<Record<TargetTake, ReturnType<typeof measure>>> = {};
  let row: number | undefined;
  const check = () => options.signal?.throwIfAborted();

  for (const [i, step] of steps.entries()) {
    const report: TargetTestStepResult = { index: i + 1, step, outcome: 'pass' };
    try {
      check();
      switch (step.action) {
        case 'verify-effect': {
          const effect = await operations.verifyEffect(module);
          check();
          report.evidence = { ...effect };
          if (effect.route !== 'send' || !Number.isSafeInteger(effect.row) || effect.row < 0) {
            throw new Error('The effect must have an active send route.');
          }
          if (effect.module !== undefined && effect.module !== module) throw new Error('The verified effect changed.');
          row = effect.row;
          break;
        }
        case 'set-send': {
          const { observed, evidence } = await operations.setSend(step.track, step.value);
          check();
          report.evidence = { ...evidence, observed };
          if (observed !== step.value) throw new Error(`Send read-back is ${observed}. Expected ${step.value}.`);
          break;
        }
        case 'capture': {
          const take = await operations.capture(module);
          check();
          if (take.module !== module || take.route !== 'send' || take.row !== row) {
            throw new Error('The effect route changed during the capture.');
          }
          const dry = result.takes?.dry;
          if (
            dry &&
            (dry.port !== take.port ||
              dry.fw_id !== take.fw_id ||
              dry.image_id !== take.image_id ||
              !sameSource(dry.source, take.source))
          ) {
            throw new Error('The capture target, firmware, or audio source changed between takes.');
          }
          captures[step.take] = measure(take);
          result.takes ??= {};
          result.takes[step.take] = take;
          const { pcm, ...evidence } = take;
          report.evidence = { ...evidence, frames: pcm.byteLength / 8 };
          break;
        }
        case 'check-audio': {
          if (!captures.dry || !captures.wet) throw new Error('Dry and wet captures are required.');
          const { evidence, error } = checkLevels(step, captures.dry, captures.wet);
          report.evidence = evidence;
          if (error) throw new Error(error);
          break;
        }
      }
    } catch (error) {
      report.outcome = 'fail';
      report.error = error instanceof Error ? error.message : String(error);
      result.outcome = 'fail';
    }
    result.steps.push(report);
    options.onStep?.(report);
    if (report.outcome === 'fail') break;
  }
  return result;
}
