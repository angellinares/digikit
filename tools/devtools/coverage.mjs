// Line coverage of the `test` level (and optionally `integration`) per project: Rust (cargo llvm-cov with nextest), TypeScript
// (Vitest v8) and Python (coverage.py through pytest-cov), as lcov plus a compact summary. A report, never a gate and no Nx target.
//
//   mise run coverage -- [--level test|integration] [--lang rust,ts,py] [--project NAME...]
//
// Writes out/coverage/{rust,ts,py}.lcov and out/coverage/summary.md (docs/TESTING.md "Coverage"). `--project` names crates, Vitest
// projects or (Python) a path fragment of the test files, e.g. `tests/devtools`. The level membership comes from
// tools/nx/test-levels.mjs and the HERMETIC list of tools/nx/cargo.mjs (read-only). The Python run needs no dependency change:
// coverage.py and pytest-cov come from `uv run --with`.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ARTIFACT_TESTS, HERMETIC } from '../nx/cargo.mjs';
import { levelOfTarget, targetOfVitestProject } from '../nx/test-levels.mjs';
import { readLcov, summarize } from './coverage-summary.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = join(ROOT, 'out', 'coverage');

const args = process.argv.slice(2);
const opt = { level: 'test', lang: ['rust', 'ts', 'py'], project: [] };
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--level') opt.level = args[++i];
  else if (args[i] === '--lang') opt.lang = args[++i].split(',');
  else if (args[i] === '--project') while (args[i + 1] && !args[i + 1].startsWith('--')) opt.project.push(args[++i]);
  else if (args[i] === '--help') {
    console.log('usage: mise run coverage -- [--level test|integration] [--lang rust,ts,py] [--project NAME...]');
    process.exit(0);
  } else {
    console.error(`coverage: unknown argument ${args[i]}`);
    process.exit(2);
  }
}
if (!['test', 'integration'].includes(opt.level)) {
  console.error('coverage: --level is test or integration');
  process.exit(2);
}

const run = (label, cmd, argv, env = {}) => {
  const t = Date.now();
  console.log(`coverage: ${label}`);
  const r = spawnSync(cmd, argv, { cwd: ROOT, stdio: 'inherit', env: { ...process.env, ...env } });
  console.log(`coverage: ${label} exit ${r.status} in ${((Date.now() - t) / 1000).toFixed(0)} s`);
  return r.status === 0;
};
const picked = (names) => (opt.project.length ? names.filter((n) => opt.project.includes(n)) : names);
const sections = [];
const failed = [];

// Rust: one `cargo llvm-cov nextest --no-report` per crate, one report. The crates of the level are the HERMETIC ones (tests without
// artifacts); the integration level runs the artifact tests of those crates (ARTIFACT_TESTS), plus any crate named by --project.
const rust = () => {
  const level = opt.level;
  const crates = level === 'test' ? Object.keys(HERMETIC) : Object.keys(ARTIFACT_TESTS);
  const chosen = opt.project.length ? opt.project : crates;
  const cov = (...a) => ['node', 'tools/nx/rust-env.mjs', '--', 'cargo', 'llvm-cov', ...a];
  const env = { CARGO_LLVM_COV_TARGET_DIR: join(ROOT, 'dist', 'cargo-llvm-cov') };
  const call = (label, a) => run(label, 'nice', ['-n', '10', ...cov(...a)], env);
  call('rust: clean', ['clean', '--workspace']);
  for (const name of chosen) {
    const filter =
      level === 'integration' && ARTIFACT_TESTS[name]
        ? ['-E', ARTIFACT_TESTS[name]]
        : level === 'test' && ARTIFACT_TESTS[name]
          ? ['-E', `not (${ARTIFACT_TESTS[name]})`]
          : [];
    if (!call(`rust: ${name}`, ['nextest', '-p', name, '--no-report', '--locked', '--offline', ...filter]))
      failed.push(`rust ${name}`);
  }
  mkdirSync(OUT, { recursive: true });
  if (!call('rust: report', ['report', '--lcov', '--output-path', join(OUT, 'rust.lcov')]))
    return failed.push('rust report');
  // project of a source file: the crate directory that contains it (cargo metadata)
  const meta = spawnSync('cargo', ['metadata', '--no-deps', '--format-version', '1', '--offline'], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 1 << 28,
  });
  const dirs = JSON.parse(meta.stdout).packages.map((p) => [p.name, dirname(p.manifest_path).replace(`${ROOT}/`, '')]);
  const files = readLcov(join(OUT, 'rust.lcov'), ROOT);
  const own = new Set(chosen);
  const projectOf = (f) => {
    const hit = dirs.filter(([, d]) => f.startsWith(`${d}/`)).sort((a, b) => b[1].length - a[1].length)[0];
    if (!hit || f.includes('/tests/')) return undefined;
    return own.has(hit[0]) ? hit[0] : undefined;
  };
  sections.push(summarize(`Rust (${level})`, files, projectOf));
};

// TypeScript: each host Vitest project of the level (vitest.host/*.json; the level of its Nx target) into its own directory.
const ts = () => {
  if (!existsSync(join(ROOT, 'node_modules', '@vitest', 'coverage-v8'))) {
    failed.push('ts: @vitest/coverage-v8 missing (pnpm add -w -D @vitest/coverage-v8@<vitest version>)');
    return sections.push(`## TypeScript (${opt.level})\n\nskipped: the Vitest coverage provider is not installed\n`);
  }
  const all = readdirSync(join(ROOT, 'vitest.host'))
    .filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(readFileSync(join(ROOT, 'vitest.host', f), 'utf8')))
    .filter((p) => levelOfTarget(p.name, targetOfVitestProject(p.name))?.level === opt.level);
  const chosen = all.filter((p) => picked([p.name]).length);
  const merged = [];
  for (const p of chosen) {
    const dir = join(OUT, 'ts', p.name);
    const ok = run(`ts: ${p.name}`, 'nice', [
      '-n',
      '10',
      'pnpm',
      'exec',
      'vitest',
      'run',
      '--config',
      'vitest.host.config.ts',
      '--project',
      p.name,
      '--coverage.enabled',
      '--coverage.provider=v8',
      '--coverage.reporter=lcov',
      `--coverage.reportsDirectory=${dir}`,
      '--coverage.include=**/*.ts',
      '--coverage.include=**/*.tsx', // relative to the project root '--coverage.exclude=**/*.test.*', '--coverage.exclude=**/tests/**',
      '--coverage.exclude=**/node_modules/**',
      '--coverage.exclude=**/*.d.ts',
    ]);
    if (!ok) failed.push(`ts ${p.name}`);
    try {
      merged.push([p, readFileSync(join(dir, 'lcov.info'), 'utf8')]);
    } catch {}
  }
  mkdirSync(OUT, { recursive: true });
  // Merged file: each project's records with absolute paths (a file two projects load keeps the larger count in the summary).
  const text = merged.map(([, t]) => t).join('');
  writeFileSync(join(OUT, 'ts.lcov'), text);
  const tmp = join(OUT, 'ts.lcov');
  if (!merged.length) return sections.push(`## TypeScript (${opt.level})\n\nno coverage produced\n`);
  const files = readLcov(tmp, ROOT);
  const dirOf = (f) =>
    chosen.filter((p) => f.startsWith(`${p.dir}/`)).sort((a, b) => b.dir.length - a.dir.length)[0]?.name;
  sections.push(summarize(`TypeScript (${opt.level})`, files, (f) => (f.includes('/tests/') ? undefined : dirOf(f))));
};

// Python: the level's test files in one pytest process; `test` is `-m "not integration"`, integration is `-m integration`.
const py = () => {
  const listed = spawnSync('git', ['ls-files', 'tests/**/test_*.py', 'modules/**/test_*.py', 'tools/**/test_*.py'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  const files = listed.stdout
    .split('\n')
    .filter(
      (f) => f && !f.startsWith('tests/regression/') && (!opt.project.length || opt.project.some((p) => f.includes(p))),
    );
  if (!files.length) return sections.push(`## Python (${opt.level})\n\nno test files selected\n`);
  mkdirSync(OUT, { recursive: true });
  const lcov = join(OUT, 'py.lcov');
  const ok = run(
    'py: pytest',
    'nice',
    [
      '-n',
      '10',
      'uv',
      'run',
      '--with',
      'coverage',
      '--with',
      'pytest-cov',
      'python',
      '-m',
      'pytest',
      '-q',
      '-p',
      'no:cacheprovider',
      '-m',
      opt.level === 'test' ? 'not integration' : 'integration',
      '--continue-on-collection-errors',
      '--cov=tools',
      '--cov=modules',
      `--cov-report=lcov:${lcov}`,
      '--cov-report=',
      ...files,
    ],
    { COVERAGE_FILE: join(OUT, '.coverage') },
  );
  if (!ok) failed.push('py pytest');
  try {
    const projectOf = (f) => {
      if (f.startsWith('modules/')) return f.split('/').slice(0, 4).join('/');
      if (f.startsWith('tools/')) return f.split('/').slice(0, 2).join('/');
      return undefined;
    };
    sections.push(summarize(`Python (${opt.level})`, readLcov(lcov, ROOT), projectOf));
  } catch {
    sections.push(`## Python (${opt.level})\n\nno coverage produced\n`);
  }
};

const langs = { rust, ts, py };
for (const l of opt.lang) {
  if (!langs[l]) {
    console.error(`coverage: unknown lang ${l}`);
    process.exit(2);
  }
  langs[l]();
}
mkdirSync(OUT, { recursive: true });
const summary = `# Coverage (level ${opt.level})\n\n${sections.join('\n')}${failed.length ? `\nfailed runs (coverage of the rest is reported): ${failed.join(', ')}\n` : ''}`;
writeFileSync(join(OUT, 'summary.md'), summary);
console.log(`\n${summary}`);
