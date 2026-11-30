// Setup-only audit mode (docs/TESTING.md "Read audit"): DIGI_READ_AUDIT_SETUP_ONLY=1 makes the rig do every setup step of a real start (image, cards, packs,
// ports) and stop before the emulator daemon starts; the test ends skipped. Used with DIGI_READ_AUDIT=<dir> to record the setup reads in minutes.
/** The note of a test skipped by setup-only mode. */
export const SETUP_ONLY_NOTE = 'read audit, setup only: setup ran, no daemon started';

/** Whether this process runs in setup-only mode. */
export function setupOnly(env: Record<string, string | undefined> = process.env): boolean {
  return env.DIGI_READ_AUDIT_SETUP_ONLY === '1';
}

/** Thrown where a real start would launch the daemon, after the setup steps ran. */
export class SetupOnlyStop extends Error {
  constructor(where: string) {
    super(`${where}: ${SETUP_ONLY_NOTE}`);
    this.name = 'SetupOnlyStop';
  }
}

export const isSetupOnlyStop = (error: unknown): error is SetupOnlyStop => error instanceof SetupOnlyStop;

/** A start outside the rig has no setup phase to stop after: it is refused, so the run lists the test as not covered and starts no daemon. */
export function refuseUncoveredStart(env: Record<string, string | undefined> = process.env): void {
  if (setupOnly(env))
    throw new Error('read audit, setup only: this test starts a daemon outside the rig (Session.start); not covered');
}
