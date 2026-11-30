import { randomUUID } from 'node:crypto';
import {
  PRE_SOCKET_HANG_MS,
  refuseLiveStartUnderReplay,
  Session,
  withinRuntimeDeadline,
  type Device,
  type SessionOptions,
} from '@digi/test-support';
import { setTimingContext, timePhase } from '../../timing.ts';
import { startNoProgressWatchdog, type Watchdog } from '../../watchdog.ts';

/** What a stock-firmware session takes: the session options, and the name its timing records carry. */
export interface EmulatorOptions extends Omit<SessionOptions, 'device' | 'onSession'> {
  /** The timing scope (default `stock firmware`). */
  scope?: string;
  /** The bound of the whole start, which also covers the daemon's load behind its socket (default twice the pre-socket hang guard). */
  startDeadlineMs?: number;
}

/** A started stock-firmware session with what its start attached. */
export interface Emulator {
  readonly session: Session;
  readonly watchdog: Watchdog;
  /** Idempotent: stops the watchdog, then closes the daemon (`keepDiagnostics` keeps its run directory). */
  close(options?: { keepDiagnostics?: boolean }): Promise<void>;
}

/** The effects of the start, so it runs against fakes. */
export interface EmulatorSteps {
  env(): Record<string, string | undefined>;
  start(options: SessionOptions): Promise<Session>;
  startWatchdog(session: Session): Watchdog;
}

const defaultSteps: EmulatorSteps = {
  env: () => process.env,
  start: (options) => Session.start(options),
  startWatchdog: (session) => startNoProgressWatchdog(session),
};

/**
 * The one start path of a session on stock firmware (no runtime of ours); the runtime rig does the same for the patched runtime.
 * In order:
 * 1. the replay guard: with `DIGI_REPLAY` set it fails before anything starts (`Session.start` also refuses, later);
 * 2. the daemon, timed as `session.startup`, under one bound (the pre-socket hang guard inside `Session.start` still covers
 *    the phases before the socket); the no-progress watchdog attaches as soon as the daemon is connected, so it covers the load;
 * 3. the timing context of the session;
 * 4. a failed start stops the watchdog and closes the daemon keeping its diagnostics, also one that connects after the bound.
 */
export async function startEmulator(
  device: Device,
  o: EmulatorOptions,
  steps: EmulatorSteps = defaultSteps,
): Promise<Emulator> {
  const { scope = 'stock firmware', startDeadlineMs = PRE_SOCKET_HANG_MS * 2, ...sessionOptions } = o;
  refuseLiveStartUnderReplay({ device, dsp: o.dsp, runtime: o.runtime }, steps.env());
  const context = { scope, device, session: randomUUID() };
  let connected: Session | undefined;
  let watchdog: Watchdog | undefined;
  const closed = new WeakSet<Session>();
  const closeFailed = (session: Session): Promise<void> => {
    if (closed.has(session)) return Promise.resolve();
    closed.add(session);
    return session.close({ preserveDiagnostics: true }).catch(() => undefined);
  };
  const starting = steps.start({
    ...sessionOptions,
    device,
    onSession: (started) => {
      connected = started;
      watchdog = steps.startWatchdog(started);
    },
  });
  let session: Session;
  try {
    session = await timePhase(
      'session.startup',
      () => withinRuntimeDeadline(Date.now() + startDeadlineMs, () => starting),
      context,
    );
  } catch (error) {
    watchdog?.stop();
    if (connected) await closeFailed(connected);
    // A start that outlives the bound or fails late must not leave a daemon behind.
    void starting.then(closeFailed, () => undefined);
    throw error;
  }
  setTimingContext(session, { ...context, dsp: session.dsp });
  let closing: Promise<void> | undefined;
  return {
    session,
    watchdog: watchdog ?? { stop() {}, tripped: undefined },
    close(options) {
      return (closing ??= (async () => {
        watchdog?.stop();
        if (options?.keepDiagnostics) session.keepDiagnostics();
        await timePhase('session.shutdown', () => session.close(), context);
      })());
    },
  };
}
