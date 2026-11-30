import type { RuntimeEvent } from './runtime-log.ts';
import type { RuntimeEvents } from './runtime-events.ts';

/** The firmware heap at one sample of the debug module's heap monitor, in bytes. */
export interface HeapSample {
  free: number;
  largest: number;
  /** The walk stopped at its bound: `free` is a lower bound. */
  cut: boolean;
  /** The free lists looked corrupt and the walk stopped. */
  bad: boolean;
}

/** LOGCFG op 10 and 11 reply: one byte, 1 while the monitor is on. */
export function parseHeapMonitorState(bytes: Uint8Array): boolean {
  if (bytes.length !== 1 || (bytes[0] !== 0 && bytes[0] !== 1)) throw new Error('heap monitor: malformed LOGCFG reply');
  return bytes[0] === 1;
}

/** HEAP_CHANGED (flags, free, largest) as a sample, or null for any other event. */
export function heapSample(event: RuntimeEvent): HeapSample | null {
  if (event.kind !== 'HEAP_CHANGED') return null;
  const [flags, free, largest] = event.args as [number, number, number];
  return { free: free >>> 0, largest: largest >>> 0, cut: (flags & 1) !== 0, bad: (flags & 2) !== 0 };
}

export class HeapMonitorUnsupported extends Error {
  constructor(target: string, why: string) {
    super(`${target} does not support the heap monitor (${why}).`);
    this.name = 'HeapMonitorUnsupported';
  }
}

type HeapSession = {
  /** LOGCFG op 10: null means this debug module predates the monitor. */
  heapMonitor(): Promise<boolean | null>;
  /** LOGCFG op 11. */
  setHeapMonitor(on: boolean): Promise<boolean>;
  info(): Promise<{ port: string; log_sink: boolean }>;
};

/**
 * Switch the heap monitor on, wait for its first sample (it logs once when switched on), run, and put the switch
 * back to what it was. The caller's RuntimeEvents cursor reads the later HEAP_CHANGED events.
 */
export async function withHeapMonitor<T>(
  session: HeapSession,
  events: Pick<RuntimeEvents, 'listen' | 'until'>,
  run: (first: HeapSample) => Promise<T>,
  { target, withinMs = 3000 }: { target?: string; withinMs?: number } = {},
): Promise<T> {
  const info = await session.info();
  const label = target ?? info.port;
  if (!info.log_sink) throw new HeapMonitorUnsupported(label, 'digikit/debug is not loaded');
  const before = await session.heapMonitor();
  if (before === null) throw new HeapMonitorUnsupported(label, 'update digikit/debug');
  await events.listen();
  try {
    if (before) await session.setHeapMonitor(false); // a switch-on logs the first sample; start from off so it does
    await session.setHeapMonitor(true);
    const event = await events.until('HEAP_CHANGED', undefined, { withinMs });
    return await run(heapSample(event)!);
  } finally {
    await session.setHeapMonitor(before);
  }
}
