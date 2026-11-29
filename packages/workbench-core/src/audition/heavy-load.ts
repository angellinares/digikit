// The runner of the heavy-load scenario: named steps run in order, each with a result and a duration, a bound on how long it may take, and the heap
// monitor's lowest free heap after it. The first step that fails or exceeds its bound ends the run: a stall is reported with the step's name and nothing is
// retried or pressed again. The steps themselves (`heavy-scenario.ts`) hold the device work; this owner holds the report.
import type { Clock } from '@digi/dk-session';
import { PollTimeout } from '@digi/dk-session';
import type { HeapSummary, HeapWatch } from './heavy-heap.ts';

export type StepOutcome = 'pass' | 'fail' | 'stall';

export interface HeavyStepResult {
  name: string;
  outcome: StepOutcome;
  /** Milliseconds on the run's clock. */
  ms: number;
  detail?: object;
  error?: string;
  /** The lowest free heap the monitor reported during the step; null when it reported none. */
  heapMinFree: number | null;
  /** The popups and dialogs the device showed during the step, as `popup: "LOAD OK"`. */
  screens?: string[];
}

export interface HeavyStep {
  name: string;
  /** The longest the step may take before it is a stall. */
  withinMs: number;
  run(): Promise<object | void>;
}

export interface HeavyReport {
  outcome: StepOutcome;
  /** The step that ended the run, when it did not pass. */
  stoppedAt?: string;
  steps: HeavyStepResult[];
  /** Steps that were never run because an earlier one did not pass. */
  skipped: string[];
  heap: HeapSummary;
}

/** A step ran past its bound. */
export class StepStall extends Error {
  constructor(name: string, withinMs: number) {
    super(`${name}: no result within ${Math.round(withinMs / 1000)} s`);
    this.name = 'StepStall';
  }
}

/** The failures that mean "nothing happened in time" rather than "something went wrong": the panel's missing-event errors and the waits' timeouts. */
function isStall(error: unknown): boolean {
  return (
    error instanceof StepStall ||
    error instanceof PollTimeout ||
    (error instanceof Error && /: no [A-Z_]+ within \d+ s\.?$|not seen within \d+ ms/.test(error.message))
  );
}

export interface HeavyLoadDeps {
  clock: Clock;
  heap: HeapWatch;
  /** Called as each step starts and ends (progress for a person watching). */
  onProgress?: (line: string) => void;
  /** Takes the popup and dialog texts seen since the last call. */
  screens?: () => string[];
}

export class HeavyLoad {
  private readonly deps: HeavyLoadDeps;

  constructor(deps: HeavyLoadDeps) {
    this.deps = deps;
  }

  /** A timer that rejects when `ms` of the run's clock pass; `cancel` ends it. */
  private bound(name: string, ms: number): { stall: Promise<never>; cancel(): void } {
    const { clock } = this.deps;
    let cancelled = false;
    const stall = (async () => {
      const start = await clock.now();
      while (!cancelled) {
        await clock.pause(Math.min(1000, ms));
        if (!cancelled && (await clock.now()) - start >= ms) throw new StepStall(name, ms);
      }
      return new Promise<never>(() => {});
    })();
    stall.catch(() => {});
    return { stall, cancel: () => void (cancelled = true) };
  }

  private async runStep(step: HeavyStep): Promise<HeavyStepResult> {
    const { clock, heap, onProgress } = this.deps;
    onProgress?.(`${step.name} ...`);
    const start = await clock.now();
    const bound = this.bound(step.name, step.withinMs);
    let outcome: StepOutcome = 'pass';
    let detail: object | undefined;
    let error: string | undefined;
    try {
      const done = await Promise.race([step.run(), bound.stall]);
      detail = done ?? undefined;
    } catch (caught) {
      outcome = isStall(caught) ? 'stall' : 'fail';
      error = caught instanceof Error ? caught.message : String(caught);
    } finally {
      bound.cancel();
    }
    const ms = (await clock.now()) - start;
    // a step that ended on a lost link has no heap to read: the read's own failure must not hide the step's
    const heapMinFree = await heap.collect().catch(() => null);
    const screens = this.deps.screens?.() ?? [];
    const result: HeavyStepResult = {
      name: step.name,
      outcome,
      ms,
      heapMinFree,
      ...(screens.length && { screens }),
      ...(detail && { detail }),
      ...(error && { error }),
    };
    onProgress?.(`${step.name}: ${outcome} in ${(ms / 1000).toFixed(1)} s${error ? `: ${error}` : ''}`);
    return result;
  }

  /** Runs the steps in order and stops at the first that is not a pass. */
  async run(steps: readonly HeavyStep[]): Promise<HeavyReport> {
    const results: HeavyStepResult[] = [];
    for (const step of steps) {
      const result = await this.runStep(step);
      results.push(result);
      if (result.outcome !== 'pass') {
        return {
          outcome: result.outcome,
          stoppedAt: step.name,
          steps: results,
          skipped: steps.slice(results.length).map((s) => s.name),
          heap: this.deps.heap.summary(),
        };
      }
    }
    return { outcome: 'pass', steps: results, skipped: [], heap: this.deps.heap.summary() };
  }
}
