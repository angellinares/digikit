// Gate plans of sample diffs: for each of the last merge commits of a branch, the tasks the merge gate selects for that merge
// against its first parent. A later change to the targets, the selection or the gate replays the same samples and diffs the files:
// the selection of every sample must stay the same, or the difference must be explained.
//
//   node tools/nx/test-plans.mjs [--ref origin/main] [--count 8] [--jobs 8] [--out out/test-ledger/plans]
//   node tools/nx/test-plans.mjs --diff OLD_DIR NEW_DIR        compare two plan directories; exit 1 on a difference
//
// Each sample runs the CURRENT checkout's gate and project config, with no checkout, worktree or install: git plumbing builds two
// synthetic commits, X (HEAD with every path the sample changed set back to its state in the sample's first parent) and Y (HEAD's
// tree on top of X). The gate runs in this checkout with DIGI_GATE_BASE=X and DIGI_GATE_HEAD=Y, so that `nx affected --base X --head Y`
// and the ownership selection read the diff X..Y and nothing of the working tree. Paths that no longer exist at HEAD are skipped
// and listed in a `#` header line of the plan file. Nothing here runs a test: the gate runs with --explain, and `nx affected --explain=FILE`
// gives the full task list that the gate prints only in part. A plan file `<sha>.txt` has one sorted line per selected unit:
//   task PROJECT:TARGET                 Nx tasks the affected step selects (the tier targets)
//   device PROJECT FILE: TARGET         a device test half the ownership selection selects
//   gate-device-smoke: ...              the fixed smoke set line
//   test:subset: ...                    the selection and skipped lines of the ownership step
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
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
      lines.add(
        raw
          .replace(/ \(limit \d+\).*$/, '')
          .replace(/^(test:subset: skipped,[^(]*?)\s*\([^)]*\)/, '$1')
          .trim(),
      );
  }
  return [...lines].sort();
};

/**
 * The paths a sample changed against its first parent, as {status, path} (renames split into delete and add).
 */
const changedPaths = (base, sha) =>
  sh('git', ['diff', '--no-renames', '--name-status', '-z', base, sha], ROOT)
    .stdout.split('\0')
    .reduce((acc, item, i, all) => {
      if (i % 2 === 0 && item) acc.push({ status: item[0], path: all[i + 1] });
      return acc;
    }, []);

const ENV_IDENTITY = {
  GIT_AUTHOR_NAME: 'plans',
  GIT_AUTHOR_EMAIL: 'plans@localhost',
  GIT_COMMITTER_NAME: 'plans',
  GIT_COMMITTER_EMAIL: 'plans@localhost',
};

const git = (args, { input, env = {} } = {}) => {
  const r = spawnSync('git', args, {
    cwd: ROOT,
    encoding: 'utf8',
    input,
    maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, ...env },
  });
  if (r.status !== 0) throw new Error(`git ${args[0]}: ${r.stderr.trim().split('\n').slice(-1)[0]}`);
  return r.stdout;
};

/** `path -> "mode sha"` of every file of a tree-ish. */
const treeFiles = (treeish) =>
  new Map(
    git(['ls-tree', '-r', '-z', treeish])
      .split('\0')
      .filter(Boolean)
      .map((entry) => {
        const tab = entry.indexOf('\t');
        const [mode, , sha] = entry.slice(0, tab).split(' ');
        return [entry.slice(tab + 1), `${mode} ${sha}`];
      }),
  );

/**
 * Builds the synthetic commits X and Y with git plumbing only (a temporary index; nothing is checked out). X is HEAD with every
 * path the sample changed set back to its state in the sample's first parent; Y has HEAD's tree on top of X, so that Nx, which diffs
 * from the merge base, sees exactly the sample's change. Returns X, Y and the skipped paths (paths that no longer exist at HEAD).
 */
const syntheticCommits = (base, sha) => {
  const head = git(['rev-parse', 'HEAD']).trim();
  const atHead = treeFiles(head);
  const atBase = treeFiles(base);
  const skipped = [];
  const info = [];
  for (const { status, path } of changedPaths(base, sha)) {
    const here = atHead.has(path);
    if (status === 'A') {
      if (here)
        info.push(`0 0000000000000000000000000000000000000000\t${path}`); // remove: the sample added it
      else skipped.push(path);
    } else if (atBase.has(path) && (status === 'D' || here))
      info.push(`${atBase.get(path)}\t${path}`); // a deletion is replayed by restoring the file
    else skipped.push(path);
  }
  const scratch = mkdtempSync(join(tmpdir(), 'test-plans-'));
  try {
    const env = { GIT_INDEX_FILE: join(scratch, 'index') };
    git(['read-tree', head], { env });
    if (info.length) git(['update-index', '--index-info'], { input: `${info.join('\n')}\n`, env });
    const tree = git(['write-tree'], { env }).trim();
    const x = git(['commit-tree', tree, '-p', head, '-m', 'synthetic base'], { env: ENV_IDENTITY }).trim();
    const y = git(['commit-tree', `${head}^{tree}`, '-p', x, '-m', 'head tree'], { env: ENV_IDENTITY }).trim();
    return { x, y, skipped };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
};

const shAsync = (command, args, env) =>
  new Promise((done) => {
    const child = spawn(command, args, { cwd: ROOT, env: { ...process.env, ...env } });
    const out = [];
    const err = [];
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => err.push(d));
    child.on('close', (status) =>
      done({ status, stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err).toString() }),
    );
  });

const planOf = async (base, head, short, seed) => {
  // Samples run side by side: each has its own scratch files.
  const env = {
    DIGI_GATE_BASE: base,
    DIGI_GATE_HEAD: head,
    DIGI_ROTATION_SEED: seed,
    DIGI_SUBSET_DIR: `out/test-ledger/scratch/${short}`,
  };
  const gate = await shAsync('node', ['tools/nx/gate.mjs', '--tier', 'merge', '--explain'], env);
  const out = `${gate.stdout}\n${gate.stderr}`;
  const targets = /gate: pnpm nx:pilot affected --base \S+ --head \S+ -t (\S+)/.exec(out)?.[1];
  if (!targets) throw new Error(`gate explain printed no affected command: ${out.trim().split('\n').slice(-1)[0]}`);
  const file = join(ROOT, 'out', 'test-ledger', 'scratch', short, 'plan-explain.json');
  mkdirSync(dirname(file), { recursive: true });
  const explain = sh(
    'pnpm',
    ['exec', 'nx', 'affected', '--base', base, '--head', head, '-t', targets, `--explain=${file}`],
    ROOT,
  );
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

const main = async (argv) => {
  if (argv.includes('--diff')) {
    const at = argv.indexOf('--diff');
    process.exit(diffDirs(resolve(argv[at + 1]), resolve(argv[at + 2])));
  }
  const ref = flag(argv, '--ref', 'origin/main');
  const out = resolve(ROOT, flag(argv, '--out', 'out/test-ledger/plans'));
  mkdirSync(out, { recursive: true });
  const list = samples(ref, Number(flag(argv, '--count', '8')));
  if (!list.length) throw new Error(`no merge commits on ${ref}`);
  const jobs = Number(flag(argv, '--jobs', '8'));
  const results = Array.from({ length: list.length });
  let next = 0;
  const worker = async () => {
    for (let i = next++; i < list.length; i = next++) {
      const { sha, base } = list[i];
      const short = sha.slice(0, 9);
      const started = Date.now();
      const { x, y, skipped } = syntheticCommits(base, sha);
      const lines = await planOf(x, y, short, sha);
      const header = skipped.length ? [`# paths of ${short} not at HEAD, skipped: ${skipped.join(' ')}`] : [];
      writeFileSync(join(out, `${short}.txt`), `${[...header, ...lines].join('\n')}\n`);
      const tasks = lines.filter((l) => l.startsWith('task ')).length;
      const devices = lines.filter((l) => l.startsWith('device ')).length;
      results[i] = `${short}: ${tasks} tasks, ${devices} device halves, ${Math.round((Date.now() - started) / 1000)}s`;
    }
  };
  await Promise.all(Array.from({ length: Math.min(jobs, list.length) }, worker));
  console.log(results.join('\n'));
  console.log(`${list.length} plans in ${out}`);
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`test-plans: ${error.message}`);
    process.exit(2);
  });
}
