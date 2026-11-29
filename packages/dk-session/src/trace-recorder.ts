// Semantic trace recorder (dormant test tooling, docs/TESTING.md "Semantic traces"): a recorder of what a device test does and sees, at the level of meaning and not of bytes.
// DIGI_TRACE=path turns it on (ndjson, one record per line):
//   input  a panel input of the test (tap/button/turn)
//   req    one host command of the dk protocol with its reply (status, body); LOG pages are not requests, they feed `event`
//   event  one runtime log event, once (de-duplicated by its identity), stamped with its firmware time `t`
//   view   a decoded view-observer state (generation, snapshot)
//   read   a guest memory word the test read as an independent witness
//   mark   the test that follows
// Every record has `a` (actions completed so far: inputs and non-LOG requests: the causal position of what follows) and `ms` (emulated ms
// of the test clock when the record was written). Poll counts, wall times and request ids are not recorded.
import { LOG_KINDS } from './gen_proto.ts';

const path = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.DIGI_TRACE;
export const traceEnabled = path !== undefined && path !== '';

let nowMs: (() => Promise<number>) | undefined;
let testName: (() => string | undefined) | undefined;
let lastTest: string | undefined;
let section: string | undefined;
/** Records written until `traceSection(undefined)` belong to a section of their own (the setup of a suite), not to the running test. */
export function traceSection(name: string | undefined): void {
  section = name;
}
let actions = 0;
const seen = new Set<string>();
let fs: typeof import('node:fs') | undefined;
let chain: Promise<void> = Promise.resolve();

/** The test clock (emulated ms) and the name of the running test: set once by the harness. */
export function traceBind(opts: { now?: () => Promise<number>; test?: () => string | undefined }): void {
  if (!traceEnabled) return;
  if (opts.now) nowMs = opts.now;
  if (opts.test) testName = opts.test;
}

function write(rec: Record<string, unknown>): void {
  fs ??= (
    globalThis as unknown as { process: { getBuiltinModule(n: string): typeof import('node:fs') } }
  ).process.getBuiltinModule('node:fs');
  fs.appendFileSync(path!, JSON.stringify(rec) + '\n');
}

const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

/** Records are written in the order the calls were made (the stamp is awaited inside a chain). */
export function trace(kind: string, payload: Record<string, unknown>, action = false): Promise<void> {
  if (!traceEnabled) return Promise.resolve();
  const a = actions;
  if (action) actions++;
  const base = testName?.();
  const name = section !== undefined && base !== undefined ? `${base} [${section}]` : base;
  chain = chain.then(async () => {
    if (name !== undefined && name !== lastTest) {
      lastTest = name;
      write({ kind: 'mark', test: name, a, ms: 0 });
    }
    let ms = 0;
    try {
      ms = Math.round((await nowMs?.()) ?? 0);
    } catch {
      /* the clock may be gone at shutdown */
    }
    write({ kind, a, ms, ...payload });
  });
  return chain;
}

const LOG = 0x20;
const decodeEvents = (body: Uint8Array): { seq: number; t: number; kind: number; flags: number; args: number[] }[] => {
  const v = new DataView(body.buffer, body.byteOffset, body.byteLength);
  const out = [];
  for (let i = 0; i < body[8]!; i++) {
    const at = 9 + 32 * i;
    out.push({
      seq: v.getUint32(at),
      t: v.getUint32(at + 4),
      kind: v.getUint16(at + 8),
      flags: v.getUint16(at + 10),
      args: [0, 1, 2, 3, 4].map((k) => v.getUint32(at + 12 + 4 * k)),
    });
  }
  return out;
};

/** One answered host command. */
export function traceRequest(
  cmd: number,
  body: Uint8Array,
  reply: { status: number; body: Uint8Array },
): Promise<void> {
  if (!traceEnabled) return Promise.resolve();
  if (cmd === LOG && reply.status === 0 && reply.body.length >= 9) {
    const fresh = decodeEvents(reply.body).filter((e) => {
      const key = `${e.seq}:${e.t}:${e.kind}:${e.args.join(',')}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return fresh.reduce(
      (p, e) =>
        p.then(() =>
          trace('event', {
            ev: LOG_KINDS[e.kind]?.[0] ?? String(e.kind),
            k: e.kind,
            seq: e.seq,
            t: e.t,
            flags: e.flags,
            args: e.args,
          }),
        ),
      Promise.resolve(),
    );
  }
  const big = body.length > 65536 || reply.body.length > 65536;
  return trace(
    'req',
    {
      cmd,
      status: reply.status,
      body: big ? `len${body.length}` : hex(body),
      reply: big ? `len${reply.body.length}` : hex(reply.body),
    },
    true,
  );
}
