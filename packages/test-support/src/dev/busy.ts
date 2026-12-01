import { RpcError } from '@digi/control-client';

/** The daemon's control error for a request that cannot run while a job is running (`BUSY`, docs/CONTROL.md). */
export const BUSY_CODE = 3;

/** How long a call waits for the running job of a daemon. */
export const BUSY_WAIT_MS = 60_000;

export const isBusy = (error: unknown): boolean => error instanceof RpcError && error.code === BUSY_CODE;

export interface BusyOptions {
  timeoutMs?: number;
  pollMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  onWait?: () => void;
  /** What the message names when the deadline passes (the run directory of the daemon). */
  daemon?: string;
}

/**
 * BUSY is a refusal before any mutation: wait for the running job to finish and try again, never cancelling it. At the deadline the call fails and the job is
 * left running.
 */
export async function retryBusy<T>(operation: () => Promise<T>, options: BusyOptions = {}): Promise<T> {
  const { timeoutMs = BUSY_WAIT_MS, pollMs = 100, now = Date.now, onWait } = options;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))); // wall-time: polling a daemon whose job has no completion event on this call
  const deadline = now() + timeoutMs;
  let waiting = false;
  for (;;) {
    try {
      return await operation();
    } catch (error) {
      if (!isBusy(error)) throw error;
      if (now() >= deadline)
        throw new Error(
          `the daemon${options.daemon ? ` in ${options.daemon}` : ''} is still busy after ${timeoutMs} ms; its running job was left intact`,
          { cause: error },
        );
      if (!waiting) onWait?.();
      waiting = true;
      await sleep(pollMs);
    }
  }
}
