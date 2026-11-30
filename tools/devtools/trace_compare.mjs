#!/usr/bin/env node
// Compare two semantic traces (DIGI_TRACE ndjson) in normal form: node tools/devtools/trace_compare.mjs A.ndjson B.ndjson [--context N]
// Exit 0 when equal, 1 at the first divergence. See docs/TESTING.md "Semantic traces".
import fs from 'node:fs';
import { compareTraces, formatDivergence, parseTrace } from '../../packages/dk-session/src/trace-normaliser.ts';

const args = process.argv.slice(2);
const at = args.indexOf('--context');
const context = at >= 0 ? Number(args.splice(at, 2)[1]) : 3;
const [pa, pb] = args;
if (!pa || !pb) {
  console.error('usage: trace_compare.mjs A.ndjson B.ndjson [--context N]');
  process.exit(2);
}
const d = compareTraces(parseTrace(fs.readFileSync(pa, 'utf8')), parseTrace(fs.readFileSync(pb, 'utf8')), { context });
if (d) {
  console.log(formatDivergence(d));
  process.exit(1);
}
console.log('traces are equal in normal form');
