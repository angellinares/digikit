// What the debug module's heap monitor saw during a heavy-load run: the lowest free heap, the smallest largest block and the flags of its samples.
// The monitor is switched on by `withHeapMonitor` (dk-session); this owner collects the HEAP_CHANGED events that come after, between the steps.
import { EventTimeout, heapSample, type HeapSample, type RuntimeEvents } from '@digi/dk-session';

export interface HeapSummary {
  samples: number;
  /** Lowest free heap seen (bytes); null before any sample. A lower bound when `cut`. */
  minFree: number | null;
  /** Lowest largest-free-block seen (bytes). */
  minLargest: number | null;
  /** Some sample's walk stopped at its bound: free is a lower bound. */
  cut: boolean;
  /** Some sample's free lists looked corrupt. */
  bad: boolean;
  /** The log lost events between two collections: the minimum may be missed. */
  lost: boolean;
}

/** Reads the HEAP_CHANGED events that arrived since the last call. A log that dropped events reports `lost` and the samples read before. */
export type HeapDrain = () => Promise<{ samples: HeapSample[]; lost: boolean }>;

/** A drain over a listening `RuntimeEvents`: the match function sees every HEAP_CHANGED and never accepts, so nothing else in the log is consumed. */
export function drainHeap(events: Pick<RuntimeEvents, 'tryUntil'>): HeapDrain {
  return async () => {
    const samples: HeapSample[] = [];
    try {
      await events.tryUntil(
        'HEAP_CHANGED',
        (event) => {
          const sample = heapSample(event);
          if (sample) samples.push(sample);
          return false;
        },
        { withinMs: 0 },
      );
      return { samples, lost: false };
    } catch (error) {
      if (error instanceof EventTimeout || !/lost \d+ events/.test(String((error as Error).message))) throw error;
      return { samples, lost: true };
    }
  };
}

export class HeapWatch {
  private readonly drain: HeapDrain;
  private count = 0;
  private minFree: number | null = null;
  private minLargest: number | null = null;
  private cut = false;
  private bad = false;
  private lost = false;

  constructor(drain: HeapDrain) {
    this.drain = drain;
  }

  /** A sample read elsewhere (the first one `withHeapMonitor` waits for). */
  note(sample: HeapSample): void {
    this.count++;
    this.cut ||= sample.cut;
    this.bad ||= sample.bad;
    this.minFree = this.minFree === null ? sample.free : Math.min(this.minFree, sample.free);
    this.minLargest = this.minLargest === null ? sample.largest : Math.min(this.minLargest, sample.largest);
  }

  /** Takes the samples that arrived since the last collection; returns the lowest free heap among them (null when none came). */
  async collect(): Promise<number | null> {
    const { samples, lost } = await this.drain();
    this.lost ||= lost;
    let low: number | null = null;
    for (const sample of samples) {
      this.note(sample);
      low = low === null ? sample.free : Math.min(low, sample.free);
    }
    return low;
  }

  summary(): HeapSummary {
    return {
      samples: this.count,
      minFree: this.minFree,
      minLargest: this.minLargest,
      cut: this.cut,
      bad: this.bad,
      lost: this.lost,
    };
  }
}
