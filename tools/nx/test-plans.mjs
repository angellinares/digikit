// Gate plans of sample diffs: for each of the last merge commits of a branch, the tasks the merge gate selects for that merge
// against its first parent. A later change to the targets, the selection or the gate replays the same samples and diffs the files:
// the selection of every sample must stay the same, or the difference must be explained.
//
//   node tools/nx/test-plans.mjs [--ref origin/main] [--count 8] [--out out/test-ledger/plans]
//   node tools/nx/test-plans.mjs --diff OLD_DIR NEW_DIR        compare two plan directories; exit 1 on a difference
//
// Each sample runs in a detached git worktree of the merge commit (out/test-ledger/wt/<sha>, removed afterwards), because the gate
// selects from the checkout it runs in. Nothing here runs a test: the gate runs with --explain, and `nx affected --explain=FILE`
// gives the full task list that the gate prints only in part. A plan file `<sha>.txt` has one sorted line per selected unit:
//   task PROJECT:TARGET                 Nx tasks the affected step selects (the tier targets)
//   device PROJECT FILE: TARGET         a device test half the ownership selection selects
//   gate-device-smoke: ...              the fixed smoke set line
//   test:subset: ...                    the selection and skipped lines of the ownership step
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

const sh = (command, args, cwd, env = {}) =>
  spawnSync(command, args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, env: { ...process.env, ...env } });

export const samples = (ref, count) =>
  sh('git', ['log', '--merges', '--first-parent', `-${count}`, '--format=%H %P', ref], ROOT)
    .stdout.split('\n')
    .filter(Boolean)
    .map((line) => {
      const [sha, base] = line.split(' ');
      return { sha, base };
    });

/** The sorted plan lines from the gate's explain output and the full task list of `nx affected --explain`. */
export const planLines = (gateOutput, affectedTasks) => {
  const lines = new Set(affectedTasks.map((t) => `task ${t}`));
  for (const raw of gateOutput.split('\n')) {
    const device = /^ {2}(\S+) (\S+\.test\.ts): (.+)$/.exec(raw);
    if (device) {
      for (const target of device[3].split(' ').filter(Boolean))
        lines.add(`device ${device[1]} ${device[2]}: ${target}`);
      continue;
    }
    if (/^ {2}gate-device-smoke: /.test(raw)) lines.add(raw.trim());
    else if (/^test:subset: (\d+ device test files selected|skipped|\d+ coupled)/.test(raw))
      lines.add(raw.replace(/ \(limit \d+\).*$/, '').trim());
  }
  return [...lines].sort();
};

const planOf = (checkout, base) => {
  const env = { DIGI_GATE_BASE: base };
  const gate = sh('node', ['tools/nx/gate.mjs', '--tier', 'merge', '--explain'], checkout, env);
  const out = `${gate.stdout}\n${gate.stderr}`;
  const targets = /gate: pnpm nx:pilot affected --base \S+ -t (\S+)/.exec(out)?.[1];
  if (!targets) throw new Error(`gate explain printed no affected command: ${out.trim().split('\n').slice(-1)[0]}`);
  const file = join(checkout, 'out', 'plan-explain.json');
  mkdirSync(dirname(file), { recursive: true });
  const explain = sh('pnpm', ['exec', 'nx', 'affected', '--base', base, '-t', targets, `--explain=${file}`], checkout);
  if (explain.status !== 0)
    throw new Error(`nx affected --explain failed: ${explain.stderr.trim().split('\n').slice(-1)[0]}`);
  const tasks = Object.keys(JSON.parse(readFileSync(file, 'utf8')).affected ?? {});
  return planLines(out, tasks);
};

const flag = (argv, name, fallback) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : fallback);

const diffDirs = (a, b) => {
  const files = [...new Set([...readdirSync(a), ...readdirSync(b)])].filter((f) => f.endsWith('.txt')).sort();
  let differs = 0;
  for (const f of files) {
    const read = (d) =>
      existsSync(join(d, f)) ? new Set(readFileSync(join(d, f), 'utf8').split('\n').filter(Boolean)) : undefined;
    const [x, y] = [read(a), read(b)];
    if (!x || !y) {
      console.log(`${f}: only in ${x ? 'old' : 'new'}`);
      differs++;
      continue;
    }
    const gone = [...x].filter((l) => !y.has(l));
    const came = [...y].filter((l) => !x.has(l));
    if (!gone.length && !came.length) continue;
    differs++;
    console.log(`${f}: ${gone.length} only in old, ${came.length} only in new`);
    for (const l of gone.slice(0, 40)) console.log(`  - ${l}`);
    for (const l of came.slice(0, 40)) console.log(`  + ${l}`);
  }
  console.log(differs ? `${differs} plan(s) differ` : `${files.length} plans identical`);
  return differs ? 1 : 0;
};

const main = (argv) => {
  if (argv.includes('--diff')) {
    const at = argv.indexOf('--diff');
    process.exit(diffDirs(resolve(argv[at + 1]), resolve(argv[at + 2])));
  }
  const ref = flag(argv, '--ref', 'origin/main');
  const out = resolve(ROOT, flag(argv, '--out', 'out/test-ledger/plans'));
  mkdirSync(out, { recursive: true });
  const list = samples(ref, Number(flag(argv, '--count', '8')));
  if (!list.length) throw new Error(`no merge commits on ${ref}`);
  for (const { sha, base } of list) {
    const short = sha.slice(0, 9);
    const dir = join(ROOT, 'out', 'test-ledger', 'wt', short);
    rmSync(dir, { recursive: true, force: true });
    sh('git', ['worktree', 'prune'], ROOT);
    const started = Date.now();
    const add = sh('git', ['worktree', 'add', '--detach', dir, sha], ROOT);
    if (add.status !== 0) throw new Error(`git worktree add ${short}: ${add.stderr.trim()}`);
    try {
      const install = sh('pnpm', ['install', '--offline', '--frozen-lockfile', '--ignore-scripts'], dir);
      if (install.status !== 0)
        throw new Error(`pnpm install in ${short}: ${install.stderr.trim().split('\n').slice(-1)[0]}`);
      const lines = planOf(dir, base);
      writeFileSync(join(out, `${short}.txt`), `${lines.join('\n')}\n`);
      const tasks = lines.filter((l) => l.startsWith('task ')).length;
      const devices = lines.filter((l) => l.startsWith('device ')).length;
      console.log(`${short}: ${tasks} tasks, ${devices} device halves, ${Math.round((Date.now() - started) / 1000)}s`);
    } finally {
      sh('git', ['worktree', 'remove', '--force', dir], ROOT);
    }
  }
  console.log(`${list.length} plans in ${out}`);
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`test-plans: ${error.message}`);
    process.exit(2);
  }
}
