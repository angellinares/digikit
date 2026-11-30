import { peekedWord } from './guest-memory.ts';
import { withinRuntimeDeadline, type Session } from './session.ts';

/** The calls of a test on a running session: each ends within 30 s of wall time or throws. */
export const bounded = <T>(operation: () => Promise<T>) => withinRuntimeDeadline(Date.now() + 30_000, operation);

/** One CF word of the guest at `address` (a running session, bounded); throws when it is unmapped. */
export const word = (session: Pick<Session, 'client'>, address: number): Promise<number> =>
  bounded(() => peekedWord((at) => session.client.memPeek(at), address));
