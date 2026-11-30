import { type Session, word } from '@digi/test-support';
import { planSymbol, type RuntimePlan } from './runtime-plan.ts';

/** The NUL-terminated string at `addr`, read by words. */
async function cstr(session: Session, addr: number, limit = 40): Promise<string> {
  if (!addr) return '';
  const out: number[] = [];
  for (let k = 0; k < limit; k += 4) {
    const w = await word(session, addr + k);
    out.push(w >>> 24, (w >>> 16) & 255, (w >>> 8) & 255, w & 255);
    if (out.includes(0)) break;
  }
  const end = out.indexOf(0);
  return Buffer.from(end < 0 ? out : out.slice(0, end)).toString('latin1');
}

export interface Tables {
  machines: Record<string, unknown>;
  params: Record<string, unknown>;
  pages: { name: string; title: string; machine: string; knobs: (string | number)[]; level: number; slots: number[] }[];
}

/** The machine, parameter and page rows with a name, decoded without pointers or type numbers (parameters are named, knobs name their parameter, pages name their machine). */
export async function decodeTables(session: Session, plan: RuntimePlan): Promise<Tables> {
  const w = (a: number) => word(session, a);
  const sym = (name: string) => planSymbol(plan, name);
  // `*.count`, `*.first` and `machines.row_size` are constant symbols: their value is the number.
  const rows = sym('machines.rows');
  const count = sym('machines.count');
  const first = sym('machines.first');
  const size = sym('machines.row_size');
  const pf = sym('pf_table');
  const pfirst = sym('params.first');
  const pcount = sym('params.count');
  const pnames = new Map<number, string>();
  const params: Record<string, unknown> = {};
  for (let k = 0; k < pcount; k++) {
    const row = pf + 60 * (pfirst + k);
    const name = await cstr(session, await w(row + 40));
    if (!name) continue;
    pnames.set(pfirst + k, name);
    const words = await Promise.all(Array.from({ length: 15 }, (_, i) => w(row + 4 * i)));
    params[name] = {
      short: await cstr(session, words[12]!),
      mirror: words[1],
      min: words[2],
      max: words[3],
      default: words[4],
      template_words: [0, 5, 6, 7, 8, 9, 11, 13, 14].map((i) => words[i]),
    };
  }
  const knob = (c: number) => pnames.get(c) ?? c;
  const mnames = new Map<number, string>();
  const machines: Record<string, unknown> = {};
  for (let k = 0; k < count; k++) {
    const row = rows + size * k;
    const name = await cstr(session, await w(row + 56));
    if (!name) continue;
    mnames.set(first + k, name);
    const f = await Promise.all(Array.from({ length: 9 }, (_, i) => w(row + 8 + 4 * i)));
    machines[name] = {
      short: await cstr(session, await w(row + 60)),
      clone_of: await w(row + 44),
      own_dsp: await w(row + 52),
      knobs: f.slice(0, 8).map(knob),
      level: f[8],
    };
  }
  const pages: Tables['pages'] = [];
  let pageRows = 0;
  let pageCount = 0;
  try {
    pageRows = sym('pages.rows');
    pageCount = sym('pages.count');
  } catch {
    // the Digitakt II has no page rows
  }
  for (let k = 0; k < pageCount; k++) {
    const row = pageRows + 84 * k;
    const machine = await w(row + 44);
    const name = await cstr(session, await w(row));
    if (!name || !mnames.has(machine)) continue;
    pages.push({
      name,
      title: await cstr(session, await w(row + 4)),
      machine: mnames.get(machine)!,
      knobs: await Promise.all(Array.from({ length: 8 }, (_, i) => w(row + 8 + 4 * i).then(knob))),
      level: await w(row + 8 + 32),
      slots: await Promise.all(Array.from({ length: 9 }, (_, i) => w(row + 48 + 4 * i))),
    });
  }
  return { machines, params, pages };
}

/** Differences between two decoded table sets (empty: equal). */
export function diffTables(a: Tables, b: Tables): string[] {
  const out: string[] = [];
  for (const kind of ['machines', 'params'] as const)
    for (const name of [...new Set([...Object.keys(a[kind]), ...Object.keys(b[kind])])].sort())
      if (JSON.stringify(a[kind][name]) !== JSON.stringify(b[kind][name]))
        out.push(`${kind.slice(0, -1)} ${name}: ${JSON.stringify(a[kind][name])} != ${JSON.stringify(b[kind][name])}`);
  const key = (p: Tables['pages'][number]) => `${p.machine}\0${p.name}`;
  const sorted = (t: Tables) => [...t.pages].sort((x, y) => (key(x) < key(y) ? -1 : key(x) > key(y) ? 1 : 0));
  if (JSON.stringify(sorted(a)) !== JSON.stringify(sorted(b)))
    out.push(`pages: ${JSON.stringify(sorted(a))} != ${JSON.stringify(sorted(b))}`);
  return out;
}
