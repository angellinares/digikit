import type { RuntimeBaseline } from '@digi/test-support';
import { planSymbol, type PreparedRuntimePlan } from '../runtime-plan.ts';

/** The guard of a baseline: the runtime's boot identity (8 bytes at `DKRT_BOOT`) must not be written. A plain image has no runtime to protect. */
export function bootIdentityGuard(
  prepared: PreparedRuntimePlan | undefined,
  hasRuntime: boolean,
): RuntimeBaseline['guard'] {
  if (!hasRuntime || !prepared) return { protect: [], allow_pc: [] };
  const boot = planSymbol(prepared.plan, 'DKRT_BOOT');
  return { protect: [{ lo: boot, hi: boot + 8, label: 'runtime boot identity' }], allow_pc: [] };
}
