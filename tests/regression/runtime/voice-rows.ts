import { type Session, word } from '@digi/test-support';
import { dspBytes } from './dsp-state.ts';
import { planSymbol, type RuntimePlan } from './runtime-plan.ts';

/** The type word of a free voice row of the DSP registry. */
export const FREE_TYPE = 0xffff_ffff;

/** The (type, pc) words of the eight voice rows of the DSP registry; a row is 24 words, `first` comes from the dyndsp info (word 6). */
export async function voiceRows(session: Session, plan: RuntimePlan): Promise<[number, number][]> {
  const rows = planSymbol(plan, 'voices.rows');
  const first = await word(session, planSymbol(plan, 'dyndsp_info') + 4 * 6);
  const out: [number, number][] = [];
  for (let k = 0; k < 8; k++) {
    const raw = await dspBytes(session, rows + 96 * (first + k), 8);
    out.push([raw.readUInt32LE(0), raw.readUInt32LE(4)]);
  }
  return out;
}
