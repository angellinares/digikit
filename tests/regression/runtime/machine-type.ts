import { type Session, word } from '@digi/test-support';
import { type RuntimePlan } from './runtime-plan.ts';
import { serviceSymbol } from './service-symbols.ts';

/** The 24-bit hash of a run-time machine's global id `<module id>:<machine id>`: the low 24 bits of FNV-1a 32. */
export function machineHash(module: string, machine: string): number {
  let h = 0x811c9dc5;
  for (const b of Buffer.from(`${module}:${machine}`)) h = Math.imul(h ^ b, 0x01000193) >>> 0;
  return h & 0xffffff;
}

/** The type number the machines service assigned to `<module>:<machine>` in this boot (`DKRT_ASSIGN` of `machines.dks`: 3 header words, 8 map words, then 64 module indices, 64 keys, 64 types). */
export async function dynType(session: Session, plan: RuntimePlan, module: string, machine: string): Promise<number> {
  const base = await serviceSymbol({ session }, plan, 'machines', 'DKRT_ASSIGN');
  const count = await word(session, base + 4);
  const want = machineHash(module, machine);
  for (let i = 0; i < count; i++) {
    const key = await word(session, base + 4 * (75 + i));
    const type = await word(session, base + 4 * (139 + i));
    if (key >>> 8 === want && type) return type;
  }
  throw new Error(`${module}:${machine} has no assigned type`);
}
