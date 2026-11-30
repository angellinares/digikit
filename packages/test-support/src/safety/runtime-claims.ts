import { type Session } from '../index.ts';
import { bounded } from '../guest/guest-access.ts';
import { liveMemory, runtimeCode } from '../guest/memory-cell.ts';
import { type RuntimePlan } from '../rig/runtime-plan.ts';

/**
 * The runtime's own memory spans over every boot of a run. A heap device claims them after the write watch is armed, so the watch's `ALLOW_PC` cannot name them;
 * `runtimeSafety` discounts the runtime's stores to them. Note each case's session before it closes.
 */
export class RuntimeClaims {
  private readonly spans = new Map<string, [number, number]>();

  /** Reads the spans the boot published in `DKRT_MEM`; a plan without that symbol has none (nothing is noted). */
  async note(session: Session, plan: RuntimePlan): Promise<void> {
    if (!Object.keys(plan.symbols).some((k) => k.endsWith(':DKRT_MEM'))) return;
    for (const span of runtimeCode(await bounded(() => liveMemory(session, plan)))) this.spans.set(span.join(), span);
  }

  /** The distinct spans [lo, hi) noted so far. */
  all(): [number, number][] {
    return [...this.spans.values()];
  }
}
