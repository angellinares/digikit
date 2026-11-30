import { DkSession, EmuUsbTransport, steppedClock } from '@digi/dk-session';
import { PROGRESS_HANG_S, withinRuntimeDeadline } from '@digi/test-support';
import { type PatchedSession } from '../test-runtime.ts';

/**
 * Read protocol state while paused using the existing USB transport's legacy 400,000-instruction poll step.
 * Wall time only guards a hang: each control call (a status read, one step) must answer within `hangMs`, so an operation of any emulated length
 * (a closure reload with logging raised steps for minutes) ends when it ends, and a daemon that stops answering fails after one `hangMs`.
 */
export async function withPausedFxProtocol<T>(
  runtime: Pick<PatchedSession, 'session'>,
  operation: (dk: DkSession) => Promise<T>,
  { hangMs = PROGRESS_HANG_S * 1000 }: { hangMs?: number } = {},
): Promise<T> {
  const call = <R>(run: () => Promise<R>) => withinRuntimeDeadline(Date.now() + hangMs, run);
  const status = await call(() => runtime.session.status());
  if (status.mode !== 'paused') throw new Error('route protocol reads require a paused runtime');
  let active = true;
  // The daemon is paused: its emulated clock moves only by the transport's steps.
  const guarded = async <R>(method: string, params?: Record<string, unknown>) => {
    if (!active) throw new Error('route protocol is no longer active');
    const result = await call(() => runtime.session.client.call<R>(method, params));
    if (!active) throw new Error('route protocol is no longer active');
    return result;
  };
  const dk = new DkSession(new EmuUsbTransport(guarded, { stepInstructions: 400_000 }), {
    clock: steppedClock(
      () => call(() => runtime.session.status()),
      (instructions, limit) => guarded('step', { instructions, ...limit }),
      { hangMs: PROGRESS_HANG_S * 1000 },
    ),
  });
  try {
    return await operation(dk);
  } finally {
    active = false;
    dk.cancelPending();
  }
}
