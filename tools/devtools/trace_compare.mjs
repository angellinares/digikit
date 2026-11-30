#!/usr/bin/env node
// Compare two semantic traces (DIGI_TRACE ndjson) in normal form: node tools/devtools/trace_compare.mjs A.ndjson B.ndjson [--context N]
// Two folders (DIGI_TRACE=dir/) compare the files of the same name: trace_compare.mjs BEFORE_DIR AFTER_DIR [--context N]
// Exit 0 when equal, 1 at the first divergence (per file in folder mode) or a missing file. See docs/TESTING.md "Semantic traces".
import fs from 'node:fs';
import path from 'node:path';
import {
  compareTraces,
  compareTraceSets,
  formatDivergence,
  parseTrace,
} from '../../packages/dk-session/src/trace-normaliser.ts';

const args = process.argv.slice(2);
const at = args.indexOf('--context');
const context = at >= 0 ? Number(args.splice(at, 2)[1]) : 3;
const [pa, pb] = args;
if (!pa || !pb) {
  console.error('usage: trace_compare.mjs A.ndjson B.ndjson | BEFORE_DIR AFTER_DIR [--context N]');
  process.exit(2);
}
const isDir = (p) => fs.existsSync(p) && fs.statSync(p).isDirectory();
if (isDir(pa) || isDir(pb)) {
  const load = (d) =>
    new Map(
      isDir(d)
        ? fs
            .readdirSync(d)
            .filter((f) => f.endsWith('.ndjson'))
            .map((f) => [f, fs.readFileSync(path.join(d, f), 'utf8')])
        : [],
    );
  let bad = false;
  for (const r of compareTraceSets(load(pa), load(pb), { context })) {
    if (r.status === 'equal') console.log(`${r.name}: equal`);
    else {
      bad = true;
      console.log(`${r.name}: ${r.status === 'differs' ? '\n' + formatDivergence(r.divergence) : r.status}`);
    }
  }
  process.exit(bad ? 1 : 0);
}
const d = compareTraces(parseTrace(fs.readFileSync(pa, 'utf8')), parseTrace(fs.readFileSync(pb, 'utf8')), { context });
if (d) {
  console.log(formatDivergence(d));
  process.exit(1);
}
console.log('traces are equal in normal form');
