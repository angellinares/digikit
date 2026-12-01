// The test ledger: every test case of the repository, so a refactor of targets, helpers or test files can prove
// that no test was lost by diffing two ledgers.
//
//   node tools/nx/test-ledger.mjs                                         write dist/test-ledger/before.json of this worktree (seconds, no build)
//   node tools/nx/test-ledger.mjs --after                                 write dist/test-ledger/after.json of this worktree
//   node tools/nx/test-ledger.mjs --out FILE                              write the ledger to FILE
//   node tools/nx/test-ledger.mjs --compiled                              the exact listing: cargo nextest and pytest collection (5 to 15 minutes)
//   node tools/nx/test-ledger.mjs --diff [OLD.json NEW.json] [--allow FILE] added and removed cases; exit 1 on a removed case not allowed
//                                                                         (no files: this worktree's before.json and after.json)
//
// dist/ belongs to one worktree, out/ is shared by all of them: the default files never collide between lanes.
//
// Rust and Python cases come from a scan of the tracked sources by default (test attributes and `def test_*`; a test that a macro
// generates or a cfg removes is not seen); case ids differ between the two modes, so diff ledgers of one mode.
// Sources (nothing here boots an emulator, starts a daemon or reads firmware):
//   Nx graph            project and target ownership, tags, runtimeAcceptance records (devices, dsp)
//   Vitest              `vitest run --testNamePattern <nothing>` per Vitest project with the JSON reporter: the files are
//                       collected (describe bodies run, hooks do not), so tests that a helper registers (runtimeTests) are listed too
//   cargo nextest list  (--compiled) the command of each rust-tests target, `run` replaced by `list` (crates linking sharc-gen are unlisted)
//   pytest              (--compiled) `--collect-only -q` over the tracked test files, once for all and once with `-m slow`
// A case that cannot be listed is named in `unlisted` with the reason; nothing is dropped silently.
//
// The allow file lists case ids that may disappear, one per line; `#` starts a comment and a trailing `*` matches a prefix.
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ARTIFACT_TESTS } from './cargo.mjs';
import { recordDevices } from './device-tests.mjs';
import { EXTRA_LEVELS, levelOfTarget, targetOfVitestProject } from './test-levels.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const VITEST_WORKERS = Math.max(2, Math.min(8, availableParallelism() - 2));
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
    // core/runtime: the units, the contract suite and the service contract suite are run by commands that filter one list.
    const base = command.split(' && ')[0].replace(/ -- .*$/, '');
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
        // (the `contract_tests` module needs the packs: rust-tests-integration)
        const assembly = how.kind === 'libtest' && c.name.includes('assembly_tests');
        const contract = how.kind === 'libtest' && c.name.startsWith('contract_tests::');
        cases.push({
          runner: how.kind === 'nextest' ? 'nextest' : 'cargo-test',
          project: project.name,
          target: assembly ? 'test-assembly' : contract ? 'rust-tests-integration' : target,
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
  const [all, slow, integration] = await Promise.all([
    collect(files, []),
    collect(files, ['-m', 'slow']),
    collect(files, ['-m', 'integration']),
  ]);
  const slowIds = new Set(slow.ids);
  const integrationIds = new Set(integration.ids);
  const cases = all.ids.map((id) => {
    const at = id.indexOf('::');
    return {
      runner: 'pytest',
      file: id.slice(0, at),
      name: id.slice(at + 2),
      slow: slowIds.has(id),
      integration: integrationIds.has(id),
    };
  });
  const unlisted = all.errors.map((l) => {
    const m = /^ERROR (\S+)(?: - (.*))?$/.exec(l);
    return { what: m?.[1] ?? l, reason: `pytest: file does not collect: ${(m?.[2] ?? '').slice(0, 160)}` };
  });
  if (!cases.length)
    unlisted.push({ what: 'pytest', reason: `no cases collected: ${lastLine(all.done.stderr || all.done.stdout)}` });
  return { cases, unlisted };
};

// ---- source scan (the default for Rust and Python) --------------------------------------------------------------------

const trackedFiles = (pattern) =>
  spawnSync('git', ['ls-files', pattern], { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 26 })
    .stdout.split('\n')
    .filter(Boolean);

const TEST_ATTRIBUTE = /^\s*#\[\s*(?:[A-Za-z_][\w]*::)*test\s*(?:\(.*\))?\s*\]/;
const FN_NAME = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+(\w+)/;

// Test functions of one Rust file: a `test` attribute (`#[test]`, `#[tokio::test(..)]`, any `#[path::test]`) and the next `fn`.
export const rustTestsOf = (text) => {
  const names = [];
  let pending = false;
  for (const line of text.split('\n')) {
    if (/^\s*\/\//.test(line)) continue;
    if (TEST_ATTRIBUTE.test(line)) {
      pending = true;
      continue;
    }
    if (!pending) continue;
    const fn = FN_NAME.exec(line);
    if (fn) {
      names.push(fn[1]);
      pending = false;
    } else if (!/^\s*(#\[|$)/.test(line)) pending = false;
  }
  return names;
};

// The Rust cases of the tracked sources. The owning project is the one with the deepest root containing the file; tests of
// patchkit's `tests/` and `src/bin` run under rust-tests-integration, assembly tests of the runtime under test-assembly.
const scanRust = (graph) => {
  const cases = [];
  for (const file of trackedFiles('*.rs')) {
    const text = readFileSync(join(ROOT, file), 'utf8');
    if (!text.includes('test')) continue;
    const names = rustTestsOf(text);
    if (!names.length) continue;
    const project = graph.owner(file);
    const rel = project?.root ? file.slice(project.root.length + 1) : file;
    let target = 'rust-tests';
    // an artifact test of a hermetic crate: `binary(NAME)` is the test file tests/NAME.rs
    const artifact = ARTIFACT_TESTS[project?.name]?.match(/binary\((\w+)\)/)?.[1];
    if (artifact) {
      if (rel === `tests/${artifact}.rs`) target = 'rust-tests-integration';
    } else if (project?.targets['rust-tests-integration'] && /^(tests|src\/bin)\//.test(rel))
      target = 'rust-tests-integration';
    else if (project?.name === 'core/runtime' && file.includes('assembly_tests')) target = 'test-assembly';
    else if (project?.name === 'core/runtime' && rel === 'src/rs/src/contract_tests.rs')
      target = 'rust-tests-integration';
    for (const name of names) cases.push({ runner: 'rust', project: project?.name, target, file, name });
  }
  return cases;
};

const DEF = /^(\s*)(?:async\s+)?def\s+(test\w*)\s*\(/;
const MARK = /^\s*@pytest\.mark\.(\w+)/;

// Test functions of one Python file: module-level `def test_*` and methods of `class Test*` or of a `unittest.TestCase` subclass. A parametrize decorator is counted, not
// expanded (`parametrized`); `slow` comes from a `@pytest.mark.slow` decorator on the function or its class, or a module `pytestmark`.
export const pythonTestsOf = (text) => {
  const cases = [];
  // The module `pytestmark` statement: its first line and the continuation lines (indented or a closing bracket).
  const pytestmark = /^pytestmark\s*=.*(?:\n(?:[ \t]+.*|[\])].*))*/m.exec(text)?.[0] ?? '';
  const moduleSlow = /\bslow\b/.test(pytestmark);
  const moduleIntegration = /\bintegration\b/.test(pytestmark);
  let marks = [];
  let owner; // { name, slow } of the enclosing `class Test*`
  for (const line of text.split('\n')) {
    const mark = MARK.exec(line);
    if (mark) {
      marks.push(mark[1]);
      continue;
    }
    if (/^\s*@/.test(line)) continue;
    const cls = /^class\s+(\w+)\s*(?:\(([^)]*)\))?/.exec(line);
    if (cls) {
      owner =
        cls[1].startsWith('Test') || /\bTestCase\b/.test(cls[2] ?? '')
          ? { name: cls[1], slow: marks.includes('slow'), integration: marks.includes('integration') }
          : undefined;
      marks = [];
      continue;
    }
    const def = DEF.exec(line);
    if (/^\s*(?:async\s+)?def\s/.test(line)) {
      if (!def) marks = [];
    }
    if (def) {
      const top = def[1].length === 0;
      if (top) owner = undefined;
      if (top || (owner && def[1].length > 0)) {
        const parametrized = marks.filter((m) => m === 'parametrize').length;
        cases.push({
          name: owner && !top ? `${owner.name}::${def[2]}` : def[2],
          slow: moduleSlow || marks.includes('slow') || (!top && owner?.slow === true),
          integration: moduleIntegration || marks.includes('integration') || (!top && owner?.integration === true),
          ...(parametrized ? { parametrized } : {}),
        });
      }
    }
    if (/^\s*(?:async\s+)?def\s/.test(line)) marks = [];
  }
  return cases;
};

const scanPython = () => {
  const cases = [];
  for (const file of pytestFiles())
    for (const c of pythonTestsOf(readFileSync(join(ROOT, file), 'utf8'))) cases.push({ runner: 'pytest', file, ...c });
  return cases;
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
  const devices = ['dt2', 'dn2', 'st'].filter((d) =>
    own.some((r) => (recordDevices(r.devices, ROOT, file) ?? []).includes(d)),
  );
  return { ...(devices.length ? { devices } : {}), dsp: own.some((r) => r.dsp === 'sharc') ? 'sharc' : 'zero' };
};

export const buildLedger = async ({ compiled = false } = {}) => {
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

    log('vitest projects');
    const jobs = ['host', 'regression'].flatMap((config) =>
      vitestProjects(config).map((project) => ({ config, project })),
    );
    const found = Array.from({ length: jobs.length });
    let next = 0;
    const worker = async () => {
      for (let i = next++; i < jobs.length; i = next++)
        found[i] = await listVitest(jobs[i].config, jobs[i].project, scratch);
    };
    await Promise.all(Array.from({ length: VITEST_WORKERS }, worker));
    jobs.forEach(({ project }, i) => {
      raw.push(...found[i].cases);
      for (const u of found[i].unlisted)
        unlisted.push({
          project: graph.owner(u.what)?.name ?? '?',
          target: targetOfVitestProject(project),
          reason: `${u.what}: ${u.reason}`,
        });
    });

    if (compiled) {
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
    } else {
      raw.push(...scanPython(), ...scanRust(graph));
    }

    const cases = [];
    const ids = new Map();
    for (const r of raw) {
      const project = r.project ? graph.projects.find((p) => p.name === r.project) : graph.owner(r.file);
      const target =
        r.target ??
        (r.runner === 'pytest'
          ? r.integration
            ? 'python-tests-integration'
            : 'python-tests'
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
        ...(r.parametrized ? { parametrized: r.parametrized } : {}),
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
  for (const level of ['test', 'integration', 'e2e', 'unknown']) {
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

const LEDGER_DIR = join(ROOT, 'dist', 'test-ledger');

const main = async (argv) => {
  const flag = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
  if (argv.includes('--diff')) {
    const at = argv.indexOf('--diff');
    const given = argv.slice(at + 1, at + 3).filter((a) => !a.startsWith('--'));
    const [oldFile, newFile] = given.length ? given : [join(LEDGER_DIR, 'before.json'), join(LEDGER_DIR, 'after.json')];
    if (!oldFile || !newFile) throw new Error('usage: --diff [OLD.json NEW.json] [--allow FILE]');
    const result = diffLedgers(
      JSON.parse(readFileSync(oldFile, 'utf8')),
      JSON.parse(readFileSync(newFile, 'utf8')),
      readAllow(flag('--allow')),
    );
    console.log(result.lines.join('\n'));
    process.exit(result.denied.length ? 1 : 0);
  }
  const out = flag('--out') ?? join(LEDGER_DIR, argv.includes('--after') ? 'after.json' : 'before.json');
  const ledger = await buildLedger({ compiled: argv.includes('--compiled') });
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
