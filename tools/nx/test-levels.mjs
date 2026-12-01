// The test level of every current Nx test target: `test` (hermetic, no firmware, no emulator), `integration` (real built
// artifacts or the SHARC-only rig, no firmware boot) or `e2e` (boots firmware in the emulator, or runs a scenario sweep over
// it). The table is data for the test ledger (tools/nx/test-ledger.mjs) and for the later renames of the targets into levels.
//
//   import { levelOfTarget, levelOfRust, TEST_LIKE } from './test-levels.mjs';
//
// `levelOfTarget(project, target)` gives `{ level, reason? }` or undefined for a target that is no test. A level of `unknown`
// carries a reason: a test-like target nobody has placed yet.
//
// The rule of the `test` level (`mise run test`): it runs on a clean runner with no firmware/, out/ data, dist/ artifact,
// emulator daemon or generated SHARC core. A test that needs one of them never sits in `test` behind a skip: it is in an
// `integration` target (a Rust crate: tools/nx/cargo.mjs `ARTIFACT_TESTS` and the crates left out of `HERMETIC`; Python:
// the pytest marker `integration`).

/** @typedef {'test'|'integration'|'e2e'|'unknown'} Level */

/** Exact target names (any project). */
export const TARGET_LEVELS = {
  // test: no device, no firmware
  'test-host': { level: 'test', note: 'Vitest host projects (vitest.host/*.json)' },
  'test:host': { level: 'test', note: 'workspace script: the host Vitest projects' },
  'python-tests': {
    level: 'test',
    note: 'pytest files selected by tools.devtools.py_select, `-m "not integration"`: no firmware, out/ data or dist/ artifact',
  },
  'python-tests-integration': {
    level: 'integration',
    note: 'pytest tests marked `integration` (firmware, out/ data, built artifacts, daemons)',
  },
  'python-tests-integration-selected': {
    level: 'integration',
    note: 'the diff-selected pytest tests marked `integration`, without the gate file (uncached: the selection is the git diff)',
  },
  // gate checks that need the patchkit build (dist/patchkit)
  'objects-check': { level: 'integration', note: 'committed objects against their sources: needs the patchkit build' },
  'catalog-check': { level: 'integration', note: 'catalog against the module sources: needs the patchkit build' },
  'repo-check': { level: 'integration', note: 'repository checks that run patchkit' },
  // integration: real built artifacts or the rig, no firmware boot
  'workbench-ts-check': {
    level: 'integration',
    note: 'type-checks the TypeScript patchkit generates from a module Workbench declaration (needs the patchkit build)',
  },
  'test-assembly': { level: 'integration', note: 'host assembly tests of the runtime (cargo test assembly_tests)' },
  'test-host-integration': {
    level: 'integration',
    note: 'host Vitest projects that read the stock image, the built plusdrive or the system package',
  },
  'test-wasm': { level: 'integration', note: 'loads the real public/*.wasm' },
  'test-compile': { level: 'integration', note: 'web-compile project: compiles real module sources' },
  'test-dsp': { level: 'integration', note: 'module DSP checks on the SHARC-only rig' },
  'test-dsp-conformance': { level: 'integration', note: 'machine and effect contract checks on the SHARC-only rig' },
  'test-dsp-conformance-all': { level: 'integration', note: 'full-input twin of test-dsp-conformance' },
  'rust-tests-integration': {
    level: 'integration',
    note: 'patchkit bins and tests/*.rs (read firmware only when run, not listed)',
  },
  // e2e: firmware in the emulator
  'test-device': { level: 'e2e', note: 'parent of the per-file device halves' },
  'test-device-full': { level: 'e2e', note: 'tier:full device tests' },
  'test-conformance': { level: 'e2e', note: 'module load and registration on both devices' },
  'test-conformance-all': { level: 'e2e', note: 'full-input twin of test-conformance' },
  stock: { level: 'e2e', note: 'stock-firmware oracles (tests/regression/dt2)' },
  'stock-all': { level: 'e2e', note: 'full-input twin of stock' },
  fx: { level: 'e2e', note: 'gate-fx-dn2 scenarios' },
  'fx-no-aot': { level: 'e2e', note: 'gate-fx-dn2 scenarios without AOT' },
  'fx-dt2': { level: 'e2e', note: 'gate-fx-dt2 scenarios' },
  pins: { level: 'e2e', note: 'PCM pin scenarios (tests/scenarios/*.json)' },
  smoke: { level: 'e2e', note: 'patchkit smoke matrix' },
  card: { level: 'e2e', note: 'card checks' },
  'fast-roots': { level: 'e2e', note: 'fast-roots check on both devices' },
  'dt2-tone': { level: 'e2e', note: 'DT2 sample tone check' },
  'test:fx': { level: 'e2e', note: 'regression script: fx-dn2 project' },
  'test:fx:dt2': { level: 'e2e', note: 'regression script: fx-dt2 project' },
  'test:stock': { level: 'e2e', note: 'regression script: stock project' },
  'test:runtime': { level: 'e2e', note: 'regression script: runtime project' },
  'test:conformance': { level: 'e2e', note: 'regression script: conformance project' },
  // test-like targets that are no test
  'test:update': {
    level: 'unknown',
    reason: 'regression script that rewrites the stock goldens (UPDATE_GOLDENS), not a test run',
  },
  'test-source': { level: 'unknown', reason: 'gate check of the test-source pattern file, not a test' },
  'vitest-host': { level: 'unknown', reason: 'gate check that vitest.host/*.json and the targets agree, not a test' },
  'ports-test': { level: 'unknown', reason: 'builds the port files with test hooks for device tests, not a test' },
};

/** Target families by pattern, first match wins (after TARGET_LEVELS). */
export const TARGET_PATTERNS = [
  [
    /^test-device(-all|-full)?--/,
    { level: 'e2e', note: 'one device test file, one device half (--dt2, --dn2, --st) or file target' },
  ],
  [/^(dt2-)?tier-/, { level: 'e2e', note: 'fx tier sweeps' }],
];

/** Targets of a gate project that are tests although the name is generic: `project:target`. */
export const PROJECT_TARGET_LEVELS = {
  'gate-device-smoke:device': { level: 'e2e', note: 'fixed cross-service smoke set (gate-device-smoke)' },
  'gate-fast-roots:fixtures': { level: 'unknown', reason: 'prepares the fast-roots fixtures, not a test' },
};

/** A target that looks like a test and is none of the above is reported as `unknown`. */
export const TEST_LIKE = /test|stock|smoke|pins|^card$|fast-roots|dt2-tone|^fx|conform|tier-|^device$/;

/**
 * Rust crates marked hermetic or lib-tested by the cargo plugin carry the tag `rust-cached` (core/runtime sets it in project.json):
 * their `rust-tests` read no firmware, generated core, out/ or dist/ data. The other crates' `rust-tests` are `integration`.
 */
export const levelOfRust = (tags = [], target = 'rust-tests') => {
  if (target === 'rust-tests-integration') return { level: 'integration' };
  return tags.includes('rust-cached')
    ? { level: 'test' }
    : {
        level: 'integration',
        note: 'crate is not hermetic in tools/nx/cargo.mjs: its tests read firmware, the generated core or out/ data',
      };
};

/** The level of a target of a project, or undefined when it is no test target. `tags` are the project's tags. */
export const levelOfTarget = (project, target, tags = []) => {
  // The level targets themselves (tools/nx/levels.mjs) are no-op parents: their cases are listed under the targets they depend on.
  if (LEVEL_NAMES.includes(target)) return undefined;
  const exact = PROJECT_TARGET_LEVELS[`${project}:${target}`];
  if (exact) return exact;
  if (target === 'rust-tests' || target === 'rust-tests-integration') return levelOfRust(tags, target);
  if (TARGET_LEVELS[target]) return TARGET_LEVELS[target];
  for (const [pattern, value] of TARGET_PATTERNS) if (pattern.test(target)) return value;
  if (TEST_LIKE.test(target)) return { level: 'unknown', reason: `no level assigned to target ${target}` };
  return undefined;
};

/** Level of a Vitest project of vitest.host.config.ts or tests/regression/vitest.config.ts: the Nx target it runs and its level. */
export const VITEST_PROJECTS = {
  // host config
  'sharc-rig-kit-integration': 'test-host-integration',
  'regression-host-integration': 'test-host-integration',
  'control-client-integration': 'test-host-integration',
  'web-wasm': 'test-wasm',
  'web-compile': 'test-compile',
  'module-rig': 'test-dsp',
  'module-pack-tests': 'test-host-integration',
  'sharc-rig-conformance': 'test-dsp-conformance',
  // regression config
  stock: 'stock',
  runtime: 'test-device',
  proofs: 'proofs',
  conformance: 'test-conformance',
  'fx-dn2': 'fx',
  'fx-dt2': 'fx-dt2',
};

/** The Nx target of a Vitest project; the host projects not named above run under test-host. */
export const targetOfVitestProject = (name) => VITEST_PROJECTS[name] ?? 'test-host';

/** `proofs` has no Nx target: named sampler and DSP proofs that boot firmware, run by hand. */
export const EXTRA_LEVELS = {
  proofs: { level: 'e2e', note: 'named proofs (tests/regression/runtime/*.test.ts), no Nx target' },
};

export const LEVEL_NAMES = ['test', 'integration', 'e2e'];

// Twins and halves are reached through their parent target; regression scripts (`test:fx`) are no Nx test of the project.
const REACHED_THROUGH_PARENT = /-all$|-full$|--|^test:/;

/**
 * The level target (`test`, `integration` or `e2e`) a target belongs to, or undefined: the level of the parent target of a
 * project, not of its full-input twins (`-all`, `-full`) or per-file halves (`--`).
 * The level targets of tools/nx/levels.mjs and the levels of tools/nx/gate.mjs take their members from here.
 */
export const levelNameOf = (project, target, tags = []) => {
  if (LEVEL_NAMES.includes(target) || REACHED_THROUGH_PARENT.test(target)) return undefined;
  const level = levelOfTarget(project, target, tags)?.level;
  return LEVEL_NAMES.includes(level) ? level : undefined;
};
