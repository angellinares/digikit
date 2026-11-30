import type { Session, SessionOptions } from '../session.ts';

/** The parts of a `Session` that a host test fakes; what a test leaves out is absent (a read of it is `undefined`). */
export interface FakeSessionParts {
  options?: Partial<SessionOptions>;
  dsp?: SessionOptions['dsp'];
  runDir?: string;
  loadResult?: unknown;
  preparedRuntimeImage?: unknown;
  pcmTapStarted?: boolean;
  /** `session.status()`: the daemon status a test fakes (see fake-clock.ts for one that advances emulated time). */
  status?: () => Promise<unknown>;
  /** The control client methods a test calls, usually `vi.fn`s. */
  client?: object;
  expectNoFault?: () => unknown;
  requireDsp?: (what: string) => void;
}

/**
 * A `Session` over fake parts, for host tests of code that takes a session. This is the one place that casts: a test names only
 * the parts its subject reads, and a subject that reads another part fails on `undefined`.
 */
export function fakeSession(parts: FakeSessionParts = {}): Session {
  // descriptors, not a spread: a getter in the parts (a `pcmTapStarted` that follows the test) stays live
  return Object.defineProperties({}, Object.getOwnPropertyDescriptors(parts)) as unknown as Session;
}
