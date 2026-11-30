// Fixed-wait check for device tests (docs/TESTING.md "Rules for tests and the gate": device tests wait on firmware events, view
// changes or emulated time, never wall time).
//
// Two rules over the device-test code: every `*.device.test.ts` and the helpers they import by a relative path (a path with a
// `tests/` segment, so product code is not scanned), plus every helper under tests/regression/runtime/ and the harness folders of packages/test-support (emulator, rig, card, safety,
// guest; a `*.test.ts` there that is not a `.device.test.ts` is a host test and is skipped).
//
//   1. Wall-time waits fail outright, no baseline: `setTimeout`, `setInterval`, `sleep(`, `Atomics.wait`, `timers/promises`. A host-side
//      hang guard carries the comment `wall-time: <why>` on its line or the line above it, or is listed in
//      `allowWallTime` of the baseline ({ file, match, why }: a line of that file containing `match`), for shared helpers that are left unedited.
//   2. Fixed emulated-time settles after an input are counted per file against fixed-waits.baseline.json: `waitClock(`, `advanceLong(`,
//      `.settle(` and `{ ms: N, why }` (the `ms` form of `ui.wait` / `until`). A rise fails; a fall fails until the smaller baseline is
//      committed. Bounded state waits (`until: { view | event | state | drained }`, events with `withinMs`) are not counted.
//
// `node tools/nx/fixed-waits.mjs --write` rewrites the baseline; `--report` prints the counts by helper and the top 20 files.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const BASELINE = join(root, 'tools/nx/fixed-waits.baseline.json');

export const WALL = [
  /\bsetTimeout\b/,
  /\bsetInterval\b/,
  /(?<![.\w])sleep\(/,
  /\bAtomics\.wait\b/,
  /['"](?:node:)?timers\/promises['"]/,
];
const ALLOW = /wall-time:/;

/** The counted fixed emulated-time waits, by the helper name shown in `--report`. */
export const FIXED = {
  waitClock: /\bwaitClock\(/,
  advanceLong: /\badvanceLong\(/,
  settle: /\.settle\(\s*[^)\s]/,
  'ms-until': /\{\s*ms:\s*(?!\s|number\b)/,
};

const isComment = (l) => /^\s*(\/\/|\*|\/\*)/.test(l);
const isDefinition = (l) => /\b(function|const|import)\b.*\b(waitClock|advanceLong)\b/.test(l) && !/await/.test(l);

/** True for a file the check covers (the closure of imports is added by `scope`). */
export const isDeviceTest = (p) => p.endsWith('.device.test.ts');
// the device-test harness: helpers under tests/regression/runtime/ and the harness folders that moved into packages/test-support (P4 step 7)
const HARNESS = [
  /^tests\/regression\/runtime\/.*\.ts$/,
  /^packages\/test-support\/src\/(?:emulator|rig|card|safety|guest)\/.*\.ts$/,
];
const isRuntimeHelper = (p) => HARNESS.some((re) => re.test(p)) && !p.endsWith('.test.ts');

/** The files of the check: `files` (tracked paths) filtered by the rules above, with the import closure of the device tests. */
export function scope(files, readText, exists = (p) => files.includes(p)) {
  const set = new Set(files.filter((p) => p.endsWith('.ts') && (isDeviceTest(p) || isRuntimeHelper(p))));
  const queue = [...set];
  const testish = (p) => (p.startsWith('tests/') || p.includes('/tests/')) && !p.includes('node_modules');
  while (queue.length) {
    const f = queue.pop();
    for (const m of (readText(f) ?? '').matchAll(/from\s+'(\.[^']+)'/g)) {
      const p = posix.join(posix.dirname(f), m[1]);
      for (const c of [p, p.replace(/\.js$/, '.ts')]) {
        if (c.endsWith('.ts') && !c.endsWith('.test.ts') && testish(c) && exists(c) && !set.has(c)) {
          set.add(c);
          queue.push(c);
        }
      }
    }
  }
  return [...set].sort();
}

/** `{ wall: [{line, text}], fixed: [{line, helper}] }` for one file. */
export function scanText(text, allow = []) {
  const lines = text.split('\n');
  const wall = [];
  const fixed = [];
  lines.forEach((l, i) => {
    if (isComment(l)) return;
    const code = l.replace(/\/\/.*$/, (m) => (ALLOW.test(m) ? m : ''));
    if (
      WALL.some((re) => re.test(code)) &&
      !ALLOW.test(l) &&
      !ALLOW.test(lines[i - 1] ?? '') &&
      !allow.some((a) => l.includes(a.match))
    )
      wall.push({ line: i + 1 });
    if (isDefinition(l)) return;
    for (const [helper, re] of Object.entries(FIXED)) if (re.test(l)) fixed.push({ line: i + 1, helper });
  });
  return { wall, fixed };
}

export function scan(paths, readText, allowWallTime = []) {
  const wall = {};
  const fixed = {};
  const byHelper = {};
  const lines = {};
  for (const p of paths) {
    const r = scanText(
      readText(p) ?? '',
      allowWallTime.filter((a) => a.file === p),
    );
    if (r.wall.length) wall[p] = r.wall.map((w) => w.line);
    if (r.fixed.length) {
      fixed[p] = r.fixed.length;
      lines[p] = r.fixed.map((f) => f.line);
      for (const f of r.fixed) byHelper[f.helper] = (byHelper[f.helper] ?? 0) + 1;
    }
  }
  return { wall, fixed, byHelper, lines };
}

/** Counts against the baseline: what rose (or is new) and what fell (or is gone). */
export function compare(found, baseline) {
  const grew = [];
  const shrank = [];
  for (const [path, n] of Object.entries(found)) {
    const was = baseline[path] ?? 0;
    if (n > was) grew.push({ path, was, now: n });
    else if (n < was) shrank.push({ path, was, now: n });
  }
  for (const [path, was] of Object.entries(baseline)) if (!(path in found)) shrank.push({ path, was, now: 0 });
  return { grew, shrank };
}

/** The report lines and the exit code for `scan` output against `baseline`. */
export function judge(result, baseline) {
  const out = [];
  let fail = false;
  for (const [p, ls] of Object.entries(result.wall)) {
    fail = true;
    out.push(
      `${p}:${ls.join(',')}: wall-time wait; wait on a firmware event or emulated time, or comment \`wall-time: <why>\` on a host-side hang guard`,
    );
  }
  const { grew, shrank } = compare(result.fixed, baseline);
  for (const g of grew) {
    fail = true;
    const at = (result.lines[g.path] ?? []).slice(-(g.now - g.was)).join(',');
    out.push(
      `${g.path}:${at}: fixed settle ${g.was} -> ${g.now}; wait with \`until: { view: 'changed' }\` or a runtime event (packages/dk-session/src/runtime-events.ts)`,
    );
  }
  for (const s of shrank) {
    fail = true;
    out.push(
      `${s.path}: fixed settles ${s.was} -> ${s.now}; fewer is good: run \`node tools/nx/fixed-waits.mjs --write\` and commit the baseline`,
    );
  }
  return { out, fail };
}

function main() {
  const args = new Set(process.argv.slice(2));
  const files = execFileSync('git', ['ls-files', '-z', '*.ts'], { cwd: root, maxBuffer: 1 << 28 })
    .toString()
    .split('\0')
    .filter(Boolean);
  const readText = (p) => (existsSync(join(root, p)) ? readFileSync(join(root, p), 'utf8') : undefined);
  const paths = scope(files, readText, (p) => existsSync(join(root, p)));
  const data = JSON.parse(readFileSync(BASELINE, 'utf8'));
  const result = scan(paths, readText, data.allowWallTime);
  const total = Object.values(result.fixed).reduce((a, b) => a + b, 0);
  console.log(`fixed-waits: ${total} fixed settles in ${Object.keys(result.fixed).length} of ${paths.length} files`);
  if (args.has('--write')) {
    if (Object.keys(result.wall).length) {
      console.error(
        judge(result, {})
          .out.filter((l) => l.includes('wall-time wait'))
          .join('\n'),
      );
      process.exit(1);
    }
    const sorted = Object.fromEntries(Object.entries(result.fixed).sort(([a], [b]) => (a < b ? -1 : 1)));
    writeFileSync(BASELINE, JSON.stringify({ allowWallTime: data.allowWallTime, fixed: sorted }, null, 2) + '\n');
    console.log('fixed-waits: baseline written');
    return;
  }
  if (args.has('--report')) {
    for (const [h, n] of Object.entries(result.byHelper).sort((a, b) => b[1] - a[1]))
      console.log(`${String(n).padStart(6)}  ${h}`);
    for (const [p, n] of Object.entries(result.fixed)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 20))
      console.log(`${String(n).padStart(6)}  ${p}`);
  }
  const { out, fail } = judge(result, data.fixed);
  if (fail) {
    for (const l of out) console.error(l);
    process.exit(1);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
