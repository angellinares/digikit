import type { CaptureSource, EffectTake } from './capture.ts';
import type { CheckTakes } from '../host/target-fixture.ts';
import { validateTargetScenario, type TargetScenario, type TargetStep, type TargetTake } from './target-scenario.ts';

type Evidence = Record<string, unknown>;

export interface TargetTestOperations {
  verifyEffect(module: string): Promise<{ route?: string; row: number; module?: string }>;
  setSend(track: 1, value: number): Promise<{ observed: number; evidence?: Evidence }>;
  capture(module: string): Promise<EffectTake>;
  /** Evaluates a scenario's `check` steps on the captured takes (the native `dsp-quality`). */
  checkTakes: CheckTakes;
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

export async function runTargetTest(
  input: TargetScenario,
  operations: TargetTestOperations,
  options: TargetTestOptions = {},
): Promise<TargetTestResult> {
  const { name, module, steps } = validateTargetScenario(input);
  const result: TargetTestResult = { schema: 'dk.target-test/1', module, name, outcome: 'pass', steps: [] };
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
          result.takes ??= {};
          result.takes[step.take] = take;
          const { pcm, ...evidence } = take;
          report.evidence = { ...evidence, frames: pcm.byteLength / 8 };
          break;
        }
        case 'check': {
          const { action: _action, ...spec } = step;
          const takes = result.takes ?? {};
          const [outcome] = await operations.checkTakes([spec], takes);
          check();
          if (!outcome) throw new Error('The check returned no result.');
          report.evidence = outcome.evidence;
          if (!outcome.pass) throw new Error(outcome.error ?? 'The check failed.');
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
    // A failed check does not hide the checks after it; any other failed step ends the run.
    if (report.outcome === 'fail' && step.action !== 'check') break;
  }
  return result;
}
