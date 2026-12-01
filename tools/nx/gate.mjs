// Scheduling policy only: native Nx still owns task dependencies and cache inputs.
import { spawnSync } from 'node:child_process';
import { mkdirSync, realpathSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readRuns, report, retrySummary, traceSummary } from './gate-history.mjs';
import { changedObjects, objectChangeMessage, objectState } from './object-state.mjs';
import { readAuditComparison, readAuditMode, readAuditRecording } from './gate-read-audit.mjs';
import { levelNameOf } from './test-levels.mjs';

const MERGE_TARGETS = [
  'lint',
  'workbench-ts-check',
  'fmt-check',
  'rust-fmt',
  'rust-clippy',
  'typecheck',
  'test-host',
  'test-host-integration',
  'test-wasm',
  'check',
  'build:ui',
  'check:ui',
  'rust-tests',
  'rust-tests-integration',
  'catalog-check',
  'objects-check',
  'repo-check',
  'pack',
  'test-device',
  'test-conformance',
  'test-dsp-conformance',
  'test-dsp',
  'stock',
  'fx',
  'fx-no-aot',
  'fx-dt2',
  'python-checks',
  'python-tests',
  'python-tests-integration',
  'python-tests-integration-selected',
  'pins',
  'fast-roots',
  'tier-quick',
  'dt2-tier-quick',
  'card',
  'smoke',
  'dt2-tone',
];

export const TIERS = {
  changed: {
    targets: [
      'lint',
      'fmt-check',
      'rust-fmt',
      'typecheck',
      'test-host',
      'python-checks',
      'objects-check',
      'catalog-check',
      'repo-check',
    ],
    access: 'rw',
    narrow: false,
    // The cached Rust unit tests (tag `rust-cached`) as a second command: a replay when their inputs did not change.
    cachedRustTests: true,
  },
  // The merge tier selects device tests by ownership (tools/nx/test-subset.mjs `--gate`, docs/TESTING.md "Nx gate"):
  // `affected` runs every target below except `test-device` and `test-conformance`; `--all-affected` puts them back (the old selection).
  merge: { targets: MERGE_TARGETS, access: 'rw', narrow: false, pgo: true, ownedDevice: true },
  full: {
    targets: [
      ...MERGE_TARGETS.filter((target) => !['test-conformance', 'test-dsp-conformance', 'stock'].includes(target)),
      'test-conformance-all',
      'test-dsp-conformance-all',
      'stock-all',
      'test-device-full',
      'tier-sweep',
      'dt2-tier-sweep',
    ],
    access: 'rw',
    narrow: false,
    runMany: true,
    pgo: true,
    // test:full always runs for real: DIGIKIT_TIER=full for every task and no cache replay
    env: { DIGIKIT_TIER: 'full' },
    skipCache: true,
  },
};

// The levels (docs/TESTING.md "Levels"): `all` is the merge gate; the others select the targets of their level, taken from
// tools/nx/test-levels.mjs. A target of no level (build, pack, clippy, check) runs only in `all`.
const STATIC_CHECKS = TIERS.changed.targets.filter((t) => !levelNameOf('', t) && t !== 'test-host');
const OF_LEVEL = (level) => [...MERGE_TARGETS, 'test-assembly'].filter((t) => levelNameOf('', t) === level);
const E2E_TARGETS = OF_LEVEL('e2e');
export const LEVELS = {
  all: TIERS.merge,
  // rust-tests (level test) runs as the cached second command: the crates marked hermetic in tools/nx/cargo.mjs.
  test: {
    ...TIERS.changed,
    targets: [...STATIC_CHECKS, ...OF_LEVEL('test').filter((t) => t !== 'rust-tests')],
  },
  integration: { targets: OF_LEVEL('integration'), access: 'rw', narrow: false },
  e2e: { targets: E2E_TARGETS, access: 'rw', narrow: false, pgo: true, ownedDevice: true },
};
// `e2e --all`: every e2e target on every project, the device tests included, without `affected`.
LEVELS['e2e-all'] = { ...LEVELS.e2e, ownedDevice: false, runMany: true };

// The extra Nx flags of a tier that always runs for real (the full tier).
export const fullTierFlags = (tier) => ({ flags: tier?.skipCache ? ['--skip-nx-cache'] : [], env: tier?.env ?? {} });

// Whether the tier's device tests are selected by ownership and not by `affected` (the tier says so and `--all-affected` is not given).
export const deviceByOwnership = (tier, allAffected) => Boolean(tier?.ownedDevice) && !allAffected;

// The gate's emulators (daemons and coupled-run) use the per-device PGO profile of DN2 and DT2.
export function pgoRead(device) {
  const result = spawnSync('uv', ['run', 'python', '-m', 'tools.emulator.native_pgo', 'check', '--device', device], {
    encoding: 'utf8',
    timeout: 60000,
  });
  const out = (result.stdout || '').trim().split('\n').filter(Boolean).at(-1) || '';
  // DT2 reports a sources-only change as "stale changed: sources"; the profile tools treat it as partial.
  if (/^partly stale|^stale changed: sources$/.test(out)) return { state: 'partial', detail: 'sources' };
  if (out.startsWith('ok')) return { state: 'ok', detail: '' };
  const stale = out.match(/^stale (?:changed: )?(.*)/);
  if (stale) return { state: 'stale', detail: stale[1] };
  if (out.startsWith('missing'))
    return { state: 'missing', detail: out.replace(/^missing\s*\(?/, '').replace(/\)$/, '') };
  return { state: 'unknown', detail: out || `check exited with ${result.status}` };
}

// Prints one line per device before the first task; returns the warning lines to repeat at the end.
export function pgoReport(read = pgoRead, env = process.env) {
  if (env.DIGI_EMU_PGO === '0') {
    console.log('gate: PGO off (DIGI_EMU_PGO=0); daemons and coupled-run build without PGO');
    return [];
  }
  const warnings = [];
  for (const device of ['dn2', 'dt2']) {
    let result;
    try {
      result = read(device);
    } catch (error) {
      result = { state: 'unknown', detail: String(error.message || error) };
    }
    const { state, detail } = result;
    const note = detail ? ` (${detail})` : '';
    if (state === 'ok') console.log(`gate: PGO ${device}: current; daemons and coupled-run use the profile`);
    else if (state === 'partial')
      console.log(`gate: PGO ${device}: partly stale (${detail}); daemons and coupled-run use the profile`);
    else if (state === 'stale') {
      console.log(`gate: PGO ${device}: stale${note}; daemons use the stale profile, coupled-run builds plain`);
      warnings.push(
        `WARNING: PGO ${device} profile is stale${note}.`,
        '  Affected: daemons use the stale profile; coupled-run builds without PGO (about 30% slower DSP).',
        `  Retrain: mise run perf:pgo:${device}`,
      );
    } else if (state === 'missing') {
      console.log(`gate: PGO ${device}: missing${note}; daemons and coupled-run build without PGO`);
      warnings.push(
        `WARNING: PGO ${device} profile is missing${note}.`,
        '  Affected: daemons and coupled-run build without PGO (about 30% slower DSP).',
        `  Retrain: mise run perf:pgo:${device}`,
      );
    } else console.log(`gate: PGO ${device}: status unknown${note}`);
  }
  for (const line of warnings) console.log(line);
  return warnings;
}

// `nx affected` arguments for the gate's diff: `--base` DIGI_GATE_BASE, and `--head` DIGI_GATE_HEAD when set (a plan replay builds
// synthetic commits; without it Nx diffs the working tree against the merge base).
export const baseArgs = (env = process.env) => [
  '--base',
  env.DIGI_GATE_BASE,
  ...(env.DIGI_GATE_HEAD ? ['--head', env.DIGI_GATE_HEAD] : []),
];

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let args = process.argv.slice(2);
  let allAffected = false;
  let wide = false;
  let allDevices = false;
  // The last --level wins, so `mise run test:plan -- --level test` overrides the task's own.
  let levelName;
  for (let i = 0; i < args.length;) {
    const inline = args[i].startsWith('--level=');
    if (inline || args[i] === '--level') {
      levelName = inline ? args[i].slice('--level='.length) : args[i + 1];
      args.splice(i, inline ? 1 : 2);
    } else i++;
  }
  const tierIndex = args.findIndex((arg) => arg === '--tier' || arg.startsWith('--tier='));
  let tier;
  if (tierIndex >= 0 || levelName) {
    let name = levelName;
    if (tierIndex >= 0) {
      const inline = args[tierIndex].startsWith('--tier=');
      name = inline ? args[tierIndex].slice('--tier='.length) : args[tierIndex + 1];
      args.splice(tierIndex, inline ? 1 : 2);
    }
    if (tierIndex < 0 && name === 'e2e' && args.includes('--all')) {
      name = 'e2e-all';
      args = args.filter((arg) => arg !== '--all');
    }
    tier = (tierIndex >= 0 ? TIERS : LEVELS)[name];
    if (!tier) {
      console.error(`gate: unknown ${tierIndex >= 0 ? 'tier' : 'level'} ${name}`);
      process.exit(2);
    }
    allAffected = args.includes('--all-affected');
    args = args.filter((arg) => arg !== '--all-affected');
    wide = args.includes('--wide');
    args = args.filter((arg) => arg !== '--wide');
    allDevices = args.includes('--all-devices');
    args = args.filter((arg) => arg !== '--all-devices');
    process.env.DIGI_GATE_BASE ||= 'origin/main'; // the local main branch is stale in lanes; origin/main is what a PR merges into
    const targets = deviceByOwnership(tier, allAffected)
      ? tier.targets.filter((t) => t !== 'test-device' && t !== 'test-conformance').join(',')
      : tier.targets.join(',');
    args = tier.runMany ? ['-t', targets, ...args] : [...baseArgs(), '-t', targets, ...args];
  }
  const explain = args.includes('--explain');
  if (tier?.pgo) {
    try {
      const warnings = pgoReport();
      if (warnings.length) {
        process.on('exit', () => {
          console.log('gate: PGO status again, from the start of the gate:');
          for (const line of warnings) console.log(line);
        });
      }
    } catch {
      /* The PGO status is advice and never fails the gate. */
    }
  }
  // Nx prints the quiet `summary` style when it detects an AI agent, so nothing appears until the end.
  // `static-failures-only` prints one line per finished task as it finishes (a tick, `nx run project:target`
  // and the cache status) and the full output of failed tasks. A person can still choose another style
  // with NX_DEFAULT_OUTPUT_STYLE or `--output-style`.
  const styled = (command) =>
    tier && !explain && !process.env.NX_DEFAULT_OUTPUT_STYLE && !args.some((arg) => arg.startsWith('--output-style'))
      ? [...command, '--output-style=static-failures-only']
      : command;
  // A CI runner has no shared cache server: the gate neither starts nor asks one (DIGI_NX_REMOTE=0 does the same by hand).
  const noRemote = Boolean(process.env.CI) || process.env.DIGI_NX_REMOTE === '0';
  if (noRemote) process.env.DIGI_NX_REMOTE = '0';
  const wrap = (command) =>
    tier && !explain && !noRemote
      ? ['node', ['tools/nx/remote-cache.mjs', 'exec', '--access', tier.access, '--', 'pnpm', 'nx:pilot', ...command]]
      : ['pnpm', ['nx:pilot', ...command]];
  const commands = [tier?.runMany ? ['run-many', ...args] : ['affected', ...args]];
  if (tier?.skipCache) commands[0].push(...fullTierFlags(tier).flags);
  if (tier?.env) Object.assign(process.env, tier.env);
  if (tier?.cachedRustTests) {
    // Affected against the gate base, limited to the cached crates by excluding the others (`--projects` would reach cargo through `affected`).
    commands.push(['affected', ...baseArgs(), '-t', 'rust-tests', '--exclude', '!tag:rust-cached']);
  }
  console.log(`gate: ${commands[0][0]} ${tier ? 'over the tier targets' : 'with the given arguments'}`);
  // The device tests the changed files select by ownership and the fixed smoke set: test-subset.mjs plans the run (it runs it itself, with the
  // remote cache and the compact output); the plan alone with --explain. Each command has its own trace dir and summary.
  const ownedCommand = deviceByOwnership(tier, allAffected)
    ? [
        'node',
        [
          'tools/nx/test-subset.mjs',
          '--gate',
          '--base',
          process.env.DIGI_GATE_BASE,
          ...(wide ? ['--wide'] : []),
          ...(allDevices ? ['--all-devices'] : []),
          ...(explain ? [] : ['--run']),
        ],
      ]
    : undefined;
  // The fan-out guard first: a change that selects too many device tests fails in seconds, before any Nx target runs.
  if (ownedCommand && !explain) {
    const guard = spawnSync(
      'node',
      [
        'tools/nx/test-subset.mjs',
        '--gate',
        '--base',
        process.env.DIGI_GATE_BASE,
        '--guard',
        ...(wide ? ['--wide'] : []),
      ],
      { stdio: 'inherit' },
    );
    if (guard.status !== 0) process.exit(guard.status ?? 1);
  }
  // The committed objects at the start: a change during the run fails the gate (object-state.mjs).
  const objectsAtStart = tier && !explain ? objectState('.') : undefined;
  const objectsMoved = () => (objectsAtStart ? changedObjects(objectsAtStart, objectState('.')) : []);
  for (const command of [...commands, ...(ownedCommand ? [ownedCommand] : [])]) {
    const isArea = command === ownedCommand;
    const [file, fileArgs] = isArea ? command : wrap(styled(command));
    console.log(`gate: ${file} ${fileArgs.join(' ')}`);
    const startedAt = Date.now();
    // A tier run keeps its trace in out/runs/gate/<stamp>/: Nx's task profile and the emulator slot waits.
    // NX_PROFILE is joined to the cwd by Nx, so it is passed relative.
    let traceDir;
    const env = { ...process.env };
    if (tier && !explain) {
      traceDir = resolve('out/runs/gate', new Date(startedAt).toISOString().replace(/[:.]/g, '-'));
      mkdirSync(traceDir, { recursive: true });
      env.NX_PROFILE = relative(process.cwd(), `${traceDir}/nx-profile.json`);
      env.DIGI_TRACE_DIR = traceDir;
      console.log(`gate: trace dir ${traceDir}`);
    }
    // Device-test runs record their reads under <trace dir>/reads; the comparison below reports the uncovered ones.
    const recording = traceDir ? readAuditRecording(traceDir, process.env) : undefined;
    if (recording) Object.assign(env, recording.env);
    const result = spawnSync(file, fileArgs, { stdio: 'inherit', env });
    if (result.error) throw result.error;
    let auditFailed = false;
    if (recording) {
      const mode = readAuditMode(process.env);
      const compare = readAuditComparison(recording, mode);
      if (compare) {
        console.log(`gate: read audit of the device-test reads (${mode === 'fail' ? 'failing' : 'report only'})`);
        auditFailed = spawnSync('node', compare, { stdio: 'inherit' }).status !== 0;
      }
    }
    if (tier && !explain) {
      // Nx records the run in its task history when the command ends; the durations come from there.
      try {
        console.log(`gate: this run, from the Nx task history\n${report(readRuns(startedAt))}`);
      } catch (error) {
        console.log(`gate: no task history (${error.message})`);
      }
      try {
        console.log(traceSummary(traceDir));
      } catch (error) {
        console.log(`gate: no trace summary (${error.message})`);
      }
      try {
        console.log(retrySummary(traceDir));
      } catch (error) {
        console.log(`gate: no retry summary (${error.message})`);
      }
    }
    const moved = objectsMoved();
    if (moved.length) {
      console.error(objectChangeMessage(moved));
      process.exit(1);
    }
    if (result.status !== 0) process.exit(result.status ?? 1);
    if (auditFailed) process.exit(1);
  }
}
