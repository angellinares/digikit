// Semantic trace normaliser and comparison (dormant test tooling, docs/TESTING.md "Semantic traces").
// A raw trace (trace-recorder.ts) keeps what a replay needs. The normal form keeps what a run MEANT: it drops the firmware time and sequence number of events,
// the emulated stamp `ms` and the action counter `a`, wall times and temp paths in strings, the bytes of a memory read beyond the requested ones, and the
// replies of polled commands (they are marked `polled`; their values are kept apart in `polled`, in order, for a replay). The random ticket of a module query (MODULE_UI call and poll requests) is masked. Consecutive equal lines collapse:
// how many times a test polled is timing, not meaning.
import { CMD, SERVICE_CMD } from './gen_proto.ts';

export interface TraceRecord {
  kind: string;
  a: number;
  ms: number;
  [key: string]: unknown;
}

/** Commands whose reply is a state the test reads again and again: the value depends on when it was read. */
export const POLLED_COMMANDS: ReadonlySet<number> = new Set([
  CMD.RELOAD_STATE,
  CMD.LOADS,
  CMD.MODULES, // its reply header word 0 is a counter that grows with each poll
  SERVICE_CMD.PROFILE_STATE,
  SERVICE_CMD.REMOTE_STATE,
]);

export interface NormalisedTest {
  test: string;
  lines: string[];
  /** Replies of polled requests, in order (`was read` lines in `lines`). */
  polled: { cmd: number; reply: string }[];
}

export function parseTrace(text: string): TraceRecord[] {
  return text
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as TraceRecord);
}

const TEMP_PATH = /(?:\/private)?\/(?:var\/folders|tmp)\/[^\s"',)]*/g;
const WALL_TIME = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g;

// MODULE_UI call (5) and poll (4): `[verb][slot][instance u32][ticket u32]...` in hex; the ticket is random per call and the reply does not echo it.
const QUERY_VERBS = new Set(['04', '05']);
function maskTicket(cmd: number, body: string): string {
  if (cmd !== CMD.MODULE_UI || !QUERY_VERBS.has(body.slice(0, 2)) || body.length < 20) return body;
  return `${body.slice(0, 12)}<ticket>${body.slice(20)}`;
}
const scrub = (s: string): string => s.replace(TEMP_PATH, '<tmp>').replace(WALL_TIME, '<time>');

function line(r: TraceRecord, polled: NormalisedTest['polled']): string | undefined {
  switch (r.kind) {
    case 'input':
      return scrub(`input ${r.op} ${r.key} ${r.down ?? r.holdMs ?? r.detents ?? ''}`.trim());
    case 'event':
      return scrub(`event ${r.ev} ${r.flags} ${(r.args as number[]).join(',')}`);
    case 'read':
      return `read 0x${(r.addr as number).toString(16)} 0x${(r.word as number).toString(16)}`;
    case 'view': {
      const { kind: _k, a: _a, ms: _ms, ...state } = r;
      return scrub(`view ${JSON.stringify(state)}`);
    }
    case 'req': {
      const cmd = r.cmd as number;
      const head = `req 0x${cmd.toString(16)} status ${r.status}`;
      if (POLLED_COMMANDS.has(cmd)) {
        polled.push({ cmd, reply: String(r.reply) });
        return `${head} polled (was read)`;
      }
      let reply = String(r.reply);
      if (cmd === SERVICE_CMD.PEEK && !reply.startsWith('len')) {
        // addr(4) len(2) data(len): keep exactly the requested bytes
        const n = parseInt(reply.slice(8, 12), 16);
        if (Number.isFinite(n)) reply = reply.slice(0, 12 + 2 * n);
      }
      return scrub(`${head} body ${maskTicket(cmd, String(r.body))} reply ${reply}`);
    }
    default:
      return undefined;
  }
}

/** Normal form per test, in trace order. Records before the first mark belong to a test named `(before first test)`. */
export function normaliseTrace(records: readonly TraceRecord[]): NormalisedTest[] {
  const out: NormalisedTest[] = [];
  let cur: NormalisedTest | undefined;
  for (const r of records) {
    if (r.kind === 'mark') {
      cur = { test: String(r.test), lines: [], polled: [] };
      out.push(cur);
      continue;
    }
    if (!cur) out.push((cur = { test: '(before first test)', lines: [], polled: [] }));
    const l = line(r, cur.polled);
    if (l !== undefined && cur.lines[cur.lines.length - 1] !== l) cur.lines.push(l);
  }
  return out;
}

export interface Divergence {
  test: string;
  /** Index into the normalised lines of the test. */
  index: number;
  a: string | undefined;
  b: string | undefined;
  /** The lines before the first difference (up to `context`). */
  before: string[];
}

export function compareTraces(
  a: readonly TraceRecord[],
  b: readonly TraceRecord[],
  opts: { context?: number } = {},
): Divergence | null {
  const context = opts.context ?? 3;
  const na = normaliseTrace(a);
  const nb = normaliseTrace(b);
  for (let t = 0; t < Math.max(na.length, nb.length); t++) {
    const x = na[t];
    const y = nb[t];
    if (!x || !y || x.test !== y.test) {
      return {
        test: x?.test ?? y!.test,
        index: 0,
        a: x ? `test ${x.test}` : undefined,
        b: y ? `test ${y.test}` : undefined,
        before: [],
      };
    }
    for (let i = 0; i < Math.max(x.lines.length, y.lines.length); i++) {
      if (x.lines[i] !== y.lines[i]) {
        return {
          test: x.test,
          index: i,
          a: x.lines[i],
          b: y.lines[i],
          before: x.lines.slice(Math.max(0, i - context), i),
        };
      }
    }
  }
  return null;
}

export function formatDivergence(d: Divergence): string {
  const cut = (s: string | undefined): string =>
    s === undefined ? '(end of trace)' : s.length > 240 ? `${s.slice(0, 240)}...` : s;
  return [
    `first divergence in '${d.test}' at line ${d.index}`,
    ...d.before.map((l) => `    ${cut(l)}`),
    `  A ${cut(d.a)}`,
    `  B ${cut(d.b)}`,
  ].join('\n');
}

export type TraceFileResult =
  | { name: string; status: 'equal' | 'missing in before' | 'missing in after' }
  | { name: string; status: 'differs'; divergence: Divergence };

/** Two folders of traces (file name to ndjson text), compared file by file in name order. */
export function compareTraceSets(
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
  opts: { context?: number } = {},
): TraceFileResult[] {
  const names = [...new Set([...before.keys(), ...after.keys()])].sort();
  return names.map((name): TraceFileResult => {
    const a = before.get(name);
    const b = after.get(name);
    if (a === undefined) return { name, status: 'missing in before' };
    if (b === undefined) return { name, status: 'missing in after' };
    const divergence = compareTraces(parseTrace(a), parseTrace(b), opts);
    return divergence ? { name, status: 'differs', divergence } : { name, status: 'equal' };
  });
}
