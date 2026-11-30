import { type Session } from '@digi/test-support';
import { bounded } from './guest-access.ts';
import { pollEmulated } from './waits.ts';

/** Wait until the boot input has finished, so the run can pause. */
export async function drainInputs(session: Session, emulatedMs = 30_000): Promise<void> {
  await pollEmulated(
    session,
    async () => {
      const status = await bounded(() => session.status());
      return { pending: status.cf.input_pending, scheduled: status.scheduled_inputs };
    },
    (state) => state.pending === 0 && state.scheduled === 0,
    { emulatedMs, intervalMs: 100, message: 'boot input has finished before pausing' },
  );
}
