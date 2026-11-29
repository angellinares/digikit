#!/usr/bin/env node
// SPIKE: compare two semantic traces (DIGI_TRACE ndjson) per test, strict and after normalising.
// usage: node tools/devtools/trace_diff.mjs A.ndjson B.ndjson [--show]
import fs from 'node:fs';

const load = (p) => fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const byTest = (recs) => {
  const out = new Map();
  let cur = '(before first test)';
  for (const r of recs) {
    if (r.kind === 'mark') cur = r.test;
    else (out.get(cur) ?? out.set(cur, []).get(cur)).push(r);
  }
  return out;
};
// strict view of one record: everything but the read stamp `ms` and the action counter `a` (both depend on poll timing)
const strict = (r) => { const { ms, a, ...rest } = r; return JSON.stringify(rest); };
// semantic view: events without their firmware time and sequence number, requests without bodies of big uploads
const loose = (r) => {
  if (r.kind === 'event') return `event ${r.ev} ${r.flags} ${r.args.join(',')}`;
  return strict(r);
};
const collapse = (xs) => xs.filter((x, i) => i === 0 || x !== xs[i - 1]);
const kinds = (recs, k) => recs.filter((r) => r.kind === k);

function firstDiff(a, b) {
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return { at: i, a: a[i], b: b[i] };
  return null;
}
const report = (name, a, b, show) => {
  const d = firstDiff(a, b);
  console.log(`  ${name.padEnd(34)} ${d ? `DIFF (${a.length} vs ${b.length}) first at ${d.at}` : `equal (${a.length})`}`);
  if (d && show) console.log(`      A: ${String(d.a).slice(0, 200)}\n      B: ${String(d.b).slice(0, 200)}`);
};

const [pa, pb, flag] = process.argv.slice(2);
const A = byTest(load(pa));
const B = byTest(load(pb));
for (const [test, ra] of A) {
  const rb = B.get(test) ?? [];
  console.log(`\n${test}`);
  const count = (rs) => Object.entries(rs.reduce((m, r) => ((m[r.kind] = (m[r.kind] ?? 0) + 1), m), {})).map(([k, v]) => `${k}=${v}`).join(' ');
  console.log(`  records A: ${count(ra)}\n  records B: ${count(rb)}`);
  const show = flag === '--show';
  report('all, strict (no ms,a)', ra.map(strict), rb.map(strict), show);
  report('all, no event t/seq', ra.map(loose), rb.map(loose), show);
  report('all, collapse repeats', collapse(ra.map(loose)), collapse(rb.map(loose)), show);
  for (const k of ['input', 'req', 'event', 'view', 'read']) {
    report(`${k} only, strict`, kinds(ra, k).map(strict), kinds(rb, k).map(strict), show);
    report(`${k} only, no t/seq, collapsed`, collapse(kinds(ra, k).map(loose)), collapse(kinds(rb, k).map(loose)), show);
  }
  // firmware time of events: how far apart are the same events in two runs
  const ea = kinds(ra, 'event'), eb = kinds(rb, 'event');
  const m = Math.min(ea.length, eb.length);
  const dts = [];
  for (let i = 0; i < m; i++) if (ea[i].ev === eb[i].ev && ea[i].seq === eb[i].seq) dts.push(Math.abs(ea[i].t - eb[i].t));
  if (dts.length) {
    dts.sort((x, y) => x - y);
    console.log(`  event t |A-B| over ${dts.length} paired events: median ${dts[dts.length >> 1]}, p90 ${dts[Math.floor(dts.length * 0.9)]}, max ${dts[dts.length - 1]}`);
  }
}
