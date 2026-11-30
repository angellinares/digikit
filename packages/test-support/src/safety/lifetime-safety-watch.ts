import { type Device, type Session } from '../index.ts';
import { record } from '../rig/artifacts.ts';
import { bounded } from '../guest/guest-access.ts';
import { RuntimeClaims } from './runtime-claims.ts';
import type { RuntimePlan } from '../rig/runtime-plan.ts';
import { runtimeSafety, type SafetyPolicy } from './write-safety.ts';
import type { SafetyReport } from '../rig/rig-options.ts';

export interface LifetimeSafetyInit {
  device: Device;
  /** The base path of the sequenced watch logs (`runtimeWatchEnv`). */
  watchOutput: string;
  /** The artifact directory the report is recorded in. */
  artifacts: string;
  policy: SafetyPolicy;
  storeExtra?: Iterable<number>;
  /** Replaces the span store, for a test. A watch always has one: there is no way to build it without. */
  claims?: RuntimeClaims;
  /** State shared across the watches of one fixture's daemons (a restart after a failed case makes a new watch). */
  overlays?: string[];
  epochs?: Set<number>;
  /** Replaces the safety check, for a test. */
  check?: typeof runtimeSafety;
}

/**
 * The write watch of one daemon lifetime: its log, the exported overlays, the emulator epochs seen, the services on the cards and the runtime's own
 * claimed spans. A heap device claims its spans after the watch is armed, so the watch's own `ALLOW_PC` cannot name them: they come from each boot's
 * `DKRT_MEM`, noted at every case end, and every check discounts them. The claims belong to the watch (no way to check without them).
 */
export class LifetimeSafetyWatch {
  readonly #init: LifetimeSafetyInit;
  readonly #claims: RuntimeClaims;
  readonly #overlays: string[];
  readonly #epochs: Set<number>;
  readonly #services = new Set<string>();
  readonly #extra: Set<number>;

  constructor(init: LifetimeSafetyInit) {
    this.#init = init;
    this.#claims = init.claims ?? new RuntimeClaims();
    this.#overlays = init.overlays ?? [];
    this.#epochs = init.epochs ?? new Set();
    this.#extra = new Set(init.storeExtra ?? []);
  }

  /** The exported overlay of every finished case (the suite's evidence appends to it). */
  get overlays(): string[] {
    return this.#overlays;
  }

  rememberEpoch(epoch: unknown): void {
    if (typeof epoch !== 'number') throw new Error('runtime status lacks epoch');
    this.#epochs.add(epoch);
  }

  addOverlay(file: string): void {
    this.#overlays.push(file);
  }

  addCardServices(names: Iterable<string>): void {
    for (const name of names) this.#services.add(name);
  }

  /** Store sectors that the scenario writes on purpose. */
  allowStoreWrites(sectors: Iterable<number>): void {
    for (const sector of sectors) this.#extra.add(sector);
  }

  /** At a case end, before the session's state is discarded: the epoch of this boot and its claimed spans. */
  async endCase(session: Session, plan: RuntimePlan): Promise<void> {
    this.rememberEpoch((await bounded(() => session.status())).epoch);
    await this.#claims.note(session, plan);
  }

  /** After the owned emulators exited: the safety check over every log and overlay, with the claimed spans. The report is recorded in the artifacts. */
  afterClose(): SafetyReport {
    const { device, watchOutput, artifacts, policy, check = runtimeSafety } = this.#init;
    const report = check(
      device,
      watchOutput,
      [...this.#overlays],
      Math.max(1, this.#epochs.size),
      policy,
      [...this.#extra],
      [...this.#services],
      this.#claims.all(),
    );
    record(artifacts, 'lifetime-safety', report);
    return report;
  }
}
