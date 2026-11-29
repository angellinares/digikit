import type { CallResult, Op, RigPort } from '../../src/rig.ts';
import { BACK } from '../../src/stereo.ts';

export type Call = Extract<Op, { call: unknown }>['call'];

/** A port that remembers the ops and answers every read with the address of the word (so a test sees which words were asked). */
export function port(answer: (c: Call) => Partial<CallResult> = () => ({})): {
  port: RigPort;
  ops: Op[];
  calls: Call[];
} {
  const ops: Op[] = [];
  const calls: Call[] = [];
  return {
    ops,
    calls,
    port: {
      async run(batch) {
        ops.push(...batch);
        const out: CallResult[] = [];
        for (const op of batch) {
          if (!('call' in op)) continue;
          calls.push(op.call);
          out.push({
            instructions: 7,
            halt: 'breakpoint',
            final_pc: BACK,
            regs: Object.fromEntries(op.call.read_regs.map((n) => [n, op.call.regs[n] ?? 0])),
            reads: op.call.reads.map(([a, n]) => Array.from({ length: n }, (_, k) => a + k)),
            stores: [],
            ...answer(op.call),
          });
        }
        return out;
      },
      async close() {},
    },
  };
}
