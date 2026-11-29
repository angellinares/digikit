// The test ledger: every test case of the repository, so a refactor of targets, helpers or test files can prove
// that no test was lost by diffing two ledgers.
//
//   node tools/nx/test-ledger.mjs --out out/test-ledger/ledger.json      write a ledger (about 5 to 15 minutes)
//   node tools/nx/test-ledger.mjs --diff OLD.json NEW.json [--allow FILE] added and removed cases; exit 1 on a removed case not allowed
//
// Sources (nothing here boots an emulator, starts a daemon or reads firmware):
//   Nx graph            project and target ownership, tags, runtimeAcceptance records (devices, dsp)
//   Vitest              `vitest run --testNamePattern <nothing>` per Vitest project with the JSON reporter: the files are
//                       collected (describe bodies run, hooks do not), so tests that a helper registers (runtimeTests) are listed too
//   cargo nextest list  the command of each rust-tests target, `run` replaced by `list` (crates linking sharc-gen are unlisted)
//   pytest              `--collect-only -q` over the tracked test files, once for all and once with `-m slow`
// A case that cannot be listed is named in `unlisted` with the reason; nothing is dropped silently.
//
// The allow file lists case ids that may disappear, one per line; `#` starts a comment and a trailing `*` matches a prefix.
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXTRA_LEVELS, levelOfTarget, targetOfVitestProject } from './test-levels.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const LISTING_LIMIT_MS = 10 * 60_000;
const log = (message) => process.stderr.write(`ledger: ${message}\n`);

const run = (command, args, options = {}) =>
  new Promise((done) => {
    const started = Date.now();
    const child = spawn(command, args, { cwd: ROOT, ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, options.limitMs ?? LISTING_LIMIT_MS);
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => err.push(d));
    child.on('close', (status) => {
      clearTimeout(timer);
      done({
        status,
        timedOut,
        ms: Date.now() - started,
        stdout: Buffer.concat(out).toString(),
        stderr: Buffer.concat(err).toString(),
      });
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      done({ status: -1, timedOut, ms: Date.now() - started, stdout: '', stderr: String(error) });
    });
  });

const lastLine = (text) =>
  text
    .trim()
    .split('\n')
    .filter((l) => l.trim())
    .slice(-1)[0]
    ?.slice(0, 200) ?? '';

// ---- the Nx graph -------------------------------------------------------------------------------------------------

const loadGraph = (scratch) => {
  const file = join(scratch, 'graph.json');
  const done = spawnSync('pnpm', ['exec', 'nx', 'graph', `--file=${file}`], { cwd: ROOT, encoding: 'utf8' });
  if (done.status !== 0) throw new Error(`nx graph failed: ${lastLine(done.stderr)}`);
  const nodes = JSON.parse(readFileSync(file, 'utf8')).graph.nodes;
  const projects = Object.entries(nodes).map(([name, node]) => ({
    name,
    root: node.data.root === '.' ? '' : node.data.root,
    tags: node.data.tags ?? [],
    targets: node.data.targets ?? {},
    records: node.data.metadata?.runtimeAcceptance ?? [],
  }));
  const byRoot = [...projects].sort((a, b) => b.root.length - a.root.length);
  // The project with the deepest root that contains `file` (a path relative to the repository root).
  const owner = (file) => byRoot.find((p) => p.root === '' || file === p.root || file.startsWith(`${p.root}/`));
  return { projects, owner };
};

// ---- Vitest ---------------------------------------------------------------------------------------------------------

const vitestProjects = (config) => {
  if (config === 'host') {
    const dir = join(ROOT, 'vitest.host');
    return readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .sort()
      .map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')).name);
  }
  return ['stock', 'runtime', 'proofs', 'conformance', 'fx-dn2', 'fx-dt2'];
};

// Collects one Vitest project without running a test: a name pattern nothing matches. The regression projects get a daemon path
// that does not exist, so that no helper can start an emulator even if a hook did run, and the full tier so that `full: true` tests register.
const listVitest = async (config, project, scratch) => {
  const file = join(scratch, `vitest-${config}-${project}.json`);
  const regression = config === 'regression';
  const args = [
    'exec',
    'vitest',
    'run',
    ...(regression ? [] : ['--config', 'vitest.host.config.ts']),
    '--project',
    project,
    '--testNamePattern',
    '^\\u0000nothing$',
    '--reporter=json',
    `--outputFile=${file}`,
    '--passWithNoTests',
  ];
  const done = await run('pnpm', args, {
    cwd: regression ? join(ROOT, 'tests/regression') : ROOT,
    env: {
      ...process.env,
      DIGI_EMUD_DT2: '/nonexistent/ledger-list-only',
      DIGI_EMUD_DN2: '/nonexistent/ledger-list-only',
      DIGIKIT_TIER: 'full',
      REGRESSION_JOBS: '1',
    },
  });
  let report;
  try {
    report = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return {
      cases: [],
      unlisted: [
        {
          what: `vitest ${config}/${project}`,
          reason: done.timedOut ? 'listing exceeded 10 minutes' : `no report: ${lastLine(done.stderr)}`,
        },
      ],
    };
  }
  const cases = [];
  const unlisted = [];
  for (const f of report.testResults) {
    const path = relative(ROOT, f.name);
    if (!f.assertionResults.length && f.status === 'failed') {
      unlisted.push({
        what: path,
        reason: `vitest ${project}: file does not collect: ${(f.message ?? '').split('\n')[0].slice(0, 160)}`,
      });
    }
    for (const a of f.assertionResults)
      cases.push({ runner: 'vitest', vitestProject: project, file: path, name: a.fullName, status: a.status });
  }
  return { cases, unlisted };
};

// ---- cargo ------------------------------------------------------------------------------------------------------------

// The `list` form of the command of a rust-tests target, or undefined when it cannot be listed here.
const listCommand = (command) => {
  if (command.includes('--gen'))
    return { reason: 'links sharc-gen: listing needs the generated SHARC core (rust-env --gen), not built here' };
  if (command.includes('cargo nextest run'))
    return {
      shell: command
        .replace('cargo nextest run', 'cargo nextest list --message-format json')
        .replace(' --no-tests=pass', ''),
      kind: 'nextest',
    };
  if (command.includes('cargo test')) {
    const base = command.replace(/ -- --skip \S+$/, '').replace(/ assembly_tests$/, '');
    return { shell: `${base} -- --list`, kind: 'libtest' };
  }
  return { reason: `command is not cargo nextest or cargo test: ${command.slice(0, 80)}` };
};

const parseNextest = (text) => {
  const start = text.indexOf('{');
  const suites = JSON.parse(text.slice(start))['rust-suites'] ?? {};
  const cases = [];
  for (const suite of Object.values(suites))
    for (const name of Object.keys(suite.testcases ?? {})) cases.push({ file: suite['binary-id'], name });
  return cases;
};

const parseLibtest = (text, file) =>
  text
    .split('\n')
    .map((l) => /^(.+): test$/.exec(l)?.[1])
    .filter(Boolean)
    .map((name) => ({ file, name }));

const listCargo = async (graph) => {
  const cases = [];
  const unlisted = [];
  const seen = new Map();
  for (const project of graph.projects)
    for (const target of ['rust-tests', 'rust-tests-integration']) {
      const spec = project.targets[target];
      const command = spec?.options?.command;
      if (!command) continue;
      const how = listCommand(command);
      if (how.reason) {
        unlisted.push({ project: project.name, target, reason: how.reason });
        continue;
      }
      if (seen.has(how.shell)) continue; // two projects share one command (gate-rust-modules)
      seen.set(how.shell, project.name);
      log(`cargo ${project.name}:${target}`);
      const done = await run('nice', ['sh', '-c', how.shell]);
      if (done.timedOut || done.status !== 0) {
        unlisted.push({
          project: project.name,
          target,
          reason: done.timedOut ? 'listing exceeded 10 minutes' : `cargo list failed: ${lastLine(done.stderr)}`,
        });
        continue;
      }
      const found =
        how.kind === 'nextest' ? parseNextest(done.stdout) : parseLibtest(done.stdout, `${project.name}/lib`);
      for (const c of found) {
        // core/runtime: the assembly tests are the test-assembly target, the rest rust-tests
        const assembly = how.kind === 'libtest' && c.name.includes('assembly_tests');
        cases.push({
          runner: how.kind === 'nextest' ? 'nextest' : 'cargo-test',
          project: project.name,
          target: assembly ? 'test-assembly' : target,
          ...c,
        });
      }
    }
  return { cases, unlisted };
};

// ---- pytest -----------------------------------------------------------------------------------------------------------

const pytestFiles = () => {
  const done = spawnSync('git', ['ls-files', '*.py'], { cwd: ROOT, encoding: 'utf8' });
  return done.stdout.split('\n').filter((f) => /(^|\/)(test_[^/]*|[^/]*_test)\.py$/.test(f));
};

const collect = async (files, extra) => {
  const done = await run('uv', [
    'run',
    'python',
    '-m',
    'pytest',
    '--collect-only',
    '-q',
    '--continue-on-collection-errors',
    '-p',
    'no:cacheprovider',
    ...extra,
    ...files,
  ]);
  const ids = done.stdout.split('\n').filter((l) => l.includes('::') && !l.startsWith(' '));
  const errors = done.stdout.split('\n').filter((l) => l.startsWith('ERROR '));
  return { ids, errors, done };
};

const listPytest = async () => {
  const files = pytestFiles();
  const [all, slow] = await Promise.all([collect(files, []), collect(files, ['-m', 'slow'])]);
  const slowIds = new Set(slow.ids);
  const cases = all.ids.map((id) => {
    const at = id.indexOf('::');
    return { runner: 'pytest', file: id.slice(0, at), name: id.slice(at + 2), slow: slowIds.has(id) };
  });
  const unlisted = all.errors.map((l) => {
    const m = /^ERROR (\S+)(?: - (.*))?$/.exec(l);
    return { what: m?.[1] ?? l, reason: `pytest: file does not collect: ${(m?.[2] ?? '').slice(0, 160)}` };
  });
  if (!cases.length)
    unlisted.push({ what: 'pytest', reason: `no cases collected: ${lastLine(all.done.stderr || all.done.stdout)}` });
  return { cases, unlisted };
};

// ---- assembling ---------------------------------------------------------------------------------------------------------

// Targets of a scenario or check sweep with no case list that this tool can read.
const SWEEP_REASON = {
  pins: 'scenario sweep (tests/scenarios/*.json through tools.emulator.coupled): no case list',
  smoke: 'patchkit smoke matrix (tools.patchkit.pk_harness): no case list',
  card: 'card and plusdrive checks run as Python modules: no case list',
  'fast-roots': 'fast_roots check: no case list',
  'dt2-tone': 'dt2_sample_check: no case list',
  device: 'gate-device-smoke: a fixed selection of device test files (the cases are in the runtime project)',
  fx: 'listed through Vitest project fx-dn2',
  'fx-no-aot': 'same scenario files as fx without AOT: no case list of its own',
  'tier-quick': 'tier sweep of the fx scenarios: no case list',
  'tier-sweep': 'tier sweep of the fx scenarios: no case list',
  'dt2-tier-quick': 'tier sweep of the fx scenarios: no case list',
  'dt2-tier-sweep': 'tier sweep of the fx scenarios: no case list',
};

const recordFacts = (project, file) => {
  const rel = project.root ? file.slice(project.root.length + 1) : file;
  const own = project.records.filter((r) => (r.files ?? []).includes(rel));
  if (!own.length) return {};
  const devices = ['dt2', 'dn2', 'st'].filter((d) => own.some((r) => (r.devices ?? []).includes(d)));
  return { ...(devices.length ? { devices } : {}), dsp: own.some((r) => r.dsp === 'sharc') ? 'sharc' : 'zero' };
};

export const buildLedger = async () => {
  const started = Date.now();
  const scratch = mkdtempSync(join(tmpdir(), 'test-ledger-'));
  try {
    const graph = loadGraph(scratch);
    const unlisted = [];
    const raw = [];

    // targets that are tests but list no case
    for (const project of graph.projects)
      for (const target of Object.keys(project.targets)) {
        const level = levelOfTarget(project.name, target, project.tags);
        if (!level) continue;
        if (level.level === 'unknown') unlisted.push({ project: project.name, target, reason: level.reason });
        else if (SWEEP_REASON[target] && !SWEEP_REASON[target].startsWith('listed'))
          unlisted.push({ project: project.name, target, reason: SWEEP_REASON[target] });
        else if (target.startsWith('test:'))
          unlisted.push({
            project: project.name,
            target,
            reason: 'a script of the project that runs a Vitest project listed elsewhere',
          });
      }

    log('vitest host projects');
    for (const config of ['host', 'regression'])
      for (const project of vitestProjects(config)) {
        const found = await listVitest(config, project, scratch);
        raw.push(...found.cases);
        for (const u of found.unlisted)
          unlisted.push({
            project: graph.owner(u.what)?.name ?? '?',
            target: targetOfVitestProject(project),
            reason: `${u.what}: ${u.reason}`,
          });
      }

    log('pytest');
    const py = await listPytest();
    raw.push(...py.cases);
    for (const u of py.unlisted)
      unlisted.push({
        project: graph.owner(u.what)?.name ?? 'tools',
        target: 'python-tests',
        reason: `${u.what}: ${u.reason}`,
      });

    const cargo = await listCargo(graph);
    raw.push(...cargo.cases);
    unlisted.push(...cargo.unlisted);

    const cases = [];
    const ids = new Map();
    for (const r of raw) {
      const project = r.project ? graph.projects.find((p) => p.name === r.project) : graph.owner(r.file);
      const target =
        r.target ??
        (r.runner === 'pytest'
          ? 'python-tests'
          : r.runner === 'vitest'
            ? targetOfVitestProject(r.vitestProject)
            : 'rust-tests');
      let level = (project && levelOfTarget(project.name, target, project.tags)) ??
        EXTRA_LEVELS[target] ?? { level: 'unknown' };
      if (r.runner === 'pytest' && r.slow) level = { level: 'integration' };
      let id = `${r.runner}|${r.file}|${r.name}`;
      const n = (ids.get(id) ?? 0) + 1;
      ids.set(id, n);
      if (n > 1) id += `#${n}`;
      const facts = r.runner === 'vitest' && target === 'test-device' && project ? recordFacts(project, r.file) : {};
      const prefix = /^(DT2|DN2|ST)\b/.exec(r.name)?.[1]?.toLowerCase();
      cases.push({
        id,
        runner: r.runner,
        project: project?.name ?? 'unowned',
        target,
        level: level.level,
        file: r.file,
        name: r.name,
        ...(prefix ? { devices: [prefix] } : facts.devices ? { devices: facts.devices } : {}),
        ...(facts.dsp ? { dsp: facts.dsp } : {}),
        ...(r.slow ? { slow: true } : {}),
        ...(level.reason ? { levelReason: level.reason } : {}),
      });
    }
    cases.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

    const summary = {
      total: cases.length,
      unlisted: unlisted.length,
      byLevel: {},
      seconds: Math.round((Date.now() - started) / 1000),
    };
    for (const c of cases) {
      const row = (summary.byLevel[c.level] ??= {});
      row[c.runner] = (row[c.runner] ?? 0) + 1;
    }
    const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).stdout.trim();
    return { commit: head, generatedAt: new Date().toISOString(), cases, unlisted, summary };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
};

// ---- output -------------------------------------------------------------------------------------------------------------

export const summaryTable = (ledger) => {
  const runners = [...new Set(ledger.cases.map((c) => c.runner))].sort();
  const rows = [['level', ...runners, 'total']];
  for (const level of ['test', 'test?', 'integration', 'e2e', 'unknown']) {
    const row = ledger.summary.byLevel[level];
    if (!row) continue;
    rows.push([
      level,
      ...runners.map((r) => String(row[r] ?? 0)),
      String(Object.values(row).reduce((a, b) => a + b, 0)),
    ]);
  }
  rows.push([
    'all',
    ...runners.map((r) => String(ledger.cases.filter((c) => c.runner === r).length)),
    String(ledger.cases.length),
  ]);
  const width = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  const lines = rows.map((r) => r.map((cell, i) => cell.padEnd(width[i])).join('  '));
  const reasons = new Map();
  for (const u of ledger.unlisted) {
    const key = u.reason.replace(/^[^:]*\.(ts|py|rs): /, '').slice(0, 110);
    reasons.set(key, (reasons.get(key) ?? 0) + 1);
  }
  const top = [...reasons].sort((a, b) => b[1] - a[1]).slice(0, 6);
  return [
    `ledger ${ledger.commit.slice(0, 9)}: ${ledger.cases.length} cases, ${ledger.unlisted.length} unlisted, ${ledger.summary.seconds}s`,
    ...lines,
    ...(top.length ? ['unlisted, top reasons:', ...top.map(([r, n]) => `  ${n}  ${r}`)] : []),
  ].join('\n');
};

const allowed = (allow, id) => allow.some((p) => (p.endsWith('*') ? id.startsWith(p.slice(0, -1)) : p === id));

export const diffLedgers = (oldLedger, newLedger, allow = []) => {
  const oldBy = new Map(oldLedger.cases.map((c) => [c.id, c]));
  const newBy = new Map(newLedger.cases.map((c) => [c.id, c]));
  const removed = oldLedger.cases.filter((c) => !newBy.has(c.id));
  const added = newLedger.cases.filter((c) => !oldBy.has(c.id));
  const moved = newLedger.cases.filter(
    (c) =>
      oldBy.has(c.id) &&
      (oldBy.get(c.id).level !== c.level ||
        oldBy.get(c.id).project !== c.project ||
        oldBy.get(c.id).target !== c.target),
  );
  const denied = removed.filter((c) => !allowed(allow, c.id));
  const group = (list) => {
    const out = new Map();
    for (const c of list) {
      const key = `${c.project} [${c.runner}]`;
      out.set(key, [...(out.get(key) ?? []), c]);
    }
    return [...out].sort(([a], [b]) => (a < b ? -1 : 1));
  };
  const lines = [
    `ledger diff: ${removed.length} removed (${denied.length} not allowed), ${added.length} added, ${moved.length} moved (level, project or target changed)`,
  ];
  for (const [key, list] of group(removed)) {
    lines.push(`removed ${key}: ${list.length}`);
    for (const c of list) lines.push(`  - ${allowed(allow, c.id) ? '(allowed) ' : ''}${c.id}`);
  }
  for (const [key, list] of group(added)) lines.push(`added ${key}: ${list.length}`);
  const transitions = new Map();
  for (const c of moved) {
    const o = oldBy.get(c.id);
    const key = `${o.level}/${o.target} -> ${c.level}/${c.target}`;
    transitions.set(key, (transitions.get(key) ?? 0) + 1);
  }
  for (const [key, n] of [...transitions].sort()) lines.push(`moved ${key}: ${n}`);
  return { lines, denied, removed, added, moved };
};

const readAllow = (file) =>
  file
    ? readFileSync(file, 'utf8')
        .split('\n')
        .map((l) => l.replace(/#.*/, '').trim())
        .filter(Boolean)
    : [];

const main = async (argv) => {
  const flag = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
  if (argv.includes('--diff')) {
    const at = argv.indexOf('--diff');
    const [oldFile, newFile] = [argv[at + 1], argv[at + 2]];
    if (!oldFile || !newFile) throw new Error('usage: --diff OLD.json NEW.json [--allow FILE]');
    const result = diffLedgers(
      JSON.parse(readFileSync(oldFile, 'utf8')),
      JSON.parse(readFileSync(newFile, 'utf8')),
      readAllow(flag('--allow')),
    );
    console.log(result.lines.join('\n'));
    process.exit(result.denied.length ? 1 : 0);
  }
  const out = flag('--out');
  if (!out) throw new Error('usage: --out FILE | --diff OLD.json NEW.json [--allow FILE]');
  const ledger = await buildLedger();
  mkdirSync(dirname(resolve(out)), { recursive: true });
  writeFileSync(out, `${JSON.stringify(ledger)}\n`);
  console.log(summaryTable(ledger));
  console.log(`wrote ${out}`);
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`test-ledger: ${error.message}`);
    process.exit(2);
  });
}
