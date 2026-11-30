import { afterAll, afterEach, beforeAll, beforeEach } from 'vitest';
import type { Session, SessionOptions } from '@digi/test-support';
import { daemonBinary } from './runtime/devices.ts';
import { startEmulator, type Emulator } from './runtime/emulator/start-emulator.ts';

export interface SessionHandle {
  /** The session of this test file; valid inside tests and hooks. */
  readonly session: Session;
}

/** One daemon per test file: started in beforeAll, closed in afterAll. Unless `restart: false`, each test
 * starts from `session.restart()`. */
export function withSession(opts: SessionOptions & { restart?: boolean }): SessionHandle {
  let emulator: Emulator | undefined;
  beforeAll(async () => {
    // Without an explicit binary or DIGI_EMUD, take the daemon from DIGI_EMUD_<DEV> or dist/daemons.json.
    const binary = opts.binary ?? (process.env.DIGI_EMUD ? undefined : daemonBinary(opts.device));
    const { device, restart: _restart, ...rest } = opts;
    emulator = await startEmulator(device, { ...rest, binary, scope: 'session handle' });
  });
  afterEach((context) => {
    if (context.task.result?.state === 'fail') emulator?.session.keepDiagnostics();
  });
  afterAll(async () => {
    await emulator?.close();
  });
  beforeEach(async () => {
    if (opts.restart !== false) await emulator!.session.restart();
  });
  return {
    get session() {
      if (!emulator) throw new Error('session not started');
      return emulator.session;
    },
  };
}
