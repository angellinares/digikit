// `mise run test:changed`: what an agent runs while iterating, with nothing to judge (docs/TESTING.md "test:changed").
// 1. The affected unit, host, lint, type and format tasks (`gate.mjs --level test`) against DIGI_GATE_BASE (default origin/main).
// 2. The device halves the merge gate would pick for the same change (primary device plus the rotation slice, as test-subset.mjs), planned and
//    preflighted, not run: the primary-device halves print as one `pnpm nx:pilot run-many` command; what only the merge gate adds (rotation,
//    device-specific halves of other devices, the smoke set) prints as one information line.
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { configsOf, preflight, problemLine, workspaceFacts } from './rig-preflight.mjs';
import { deviceOfLeaf, primaryDevice } from './primary-device.mjs';
import {
  affectedTasks,
  baseSelection,
  DEVICE_SMOKE,
  invocations,
  loadProjects,
  selectedPairs,
} from './test-subset.mjs';

const idOf = (p) => `${p.project}:${p.target}`;

// The one command for a set of pairs (`invocations` makes one call per target when the cross product is not exact; they join with &&).
export const commandOf = (pairs, projects) =>
  invocations(pairs, projects)
    .map((call) => `pnpm nx:pilot ${call.join(' ')}`)
    .join(' && ');

/**
 * The device plan from the gate's pairs for this change. `now`: the halves of the primary device (and the conformance tasks), the proof an
 * iteration needs. `merge`: what only the merge gate adds (rotation and device-specific halves of other devices, the smoke set), as information.
 * The rig preflight covers all of them. Returns `{ now, merge, halves, problems }`; `merge` is `{ halves: string[], smoke: boolean }`.
 */
export const devicePlan = ({ pairs, primary, projects, facts }) => {
  const other = (p) =>
    p.project === DEVICE_SMOKE.project || (deviceOfLeaf(p.target) && deviceOfLeaf(p.target) !== primary);
  const now = pairs.filter((p) => !other(p));
  const later = pairs.filter(other);
  const { halves, problems } = preflight(pairs.map(idOf), configsOf(projects), facts);
  return {
    now: now.length ? commandOf(now, projects) : '',
    merge: {
      halves: later.filter((p) => p.project !== DEVICE_SMOKE.project).map(idOf),
      smoke: later.some((p) => p.project === DEVICE_SMOKE.project),
    },
    halves,
    problems,
  };
};

// The printed lines of a plan: the preflight line (problems listed), the command to run now, what the merge gate adds.
export const planLines = (plan) => {
  const { halves, smoke } = plan.merge;
  const extra = [
    ...(halves.length
      ? [`${halves.length} other-device halves (${halves.slice(0, 4).join(' ')}${halves.length > 4 ? ' ...' : ''})`]
      : []),
    ...(smoke ? ['the smoke set'] : []),
  ];
  return [
    `test:changed: rig preflight: ${plan.halves.length} halves, ${plan.problems.length} problems`,
    ...plan.problems.map((p) => `  ${problemLine(p)}`),
    ...(plan.now
      ? ['test:changed: device proof now (primary device):', `  ${plan.now}`]
      : ['test:changed: no primary-device test selected']),
    ...(extra.length ? [`test:changed: at merge, the gate also runs: ${extra.join(' and ')}`] : []),
  ];
};

// The gate's output reduced to what an iteration reads: one line on a pass, the failure blocks (from the first failed task to Nx's own summary
// line `nx: N ok, M failed`) on a failure. The run summary (profile, slowest tasks, trace, slots) is the gate's, for `mise run test`.
export const gateReport = (stdout, stderr, status) => {
  const lines = `${stdout}\n${stderr}`.split('\n');
  const ok = lines.filter((l) => l.startsWith('✔')).length;
  if (status === 0) return [`test:changed: unit and static tasks passed (${ok} tasks)`];
  const from = lines.findIndex((l) => l.startsWith('✖'));
  const to = lines.findIndex((l, i) => i > from && /^nx: .*failed/.test(l));
  const block = from < 0 ? lines.slice(-40) : lines.slice(from, to < 0 ? undefined : to + 1);
  return [...block, `test:changed: unit and static tasks FAILED (${ok} passed)`];
};

// The selection runs quietly: test-subset.mjs narrates it for people who ask (`mise run test:plan`).
const quiet = (fn) => {
  const log = console.log;
  console.log = () => {};
  try {
    return fn();
  } finally {
    console.log = log;
  }
};

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(fileURLToPath(import.meta.url), '../../..');
  const base = (process.env.DIGI_GATE_BASE ||= 'origin/main');
  const gate = spawnSync('node', ['tools/nx/gate.mjs', '--level', 'test'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 1 << 28,
  });
  for (const line of gateReport(gate.stdout ?? '', gate.stderr ?? '', gate.status)) console.log(line);
  const projects = loadProjects(root);
  const plans = quiet(() => {
    const affected = affectedTasks(base);
    const { selection } = baseSelection(root, projects, { base });
    return selectedPairs(projects, selection, { base, affected }).pairs;
  });
  const plan = devicePlan({
    pairs: plans,
    primary: primaryDevice(root),
    projects,
    facts: workspaceFacts(root, projects),
  });
  for (const line of planLines(plan)) console.log(line);
  process.exit(gate.status || (plan.problems.length ? 1 : 0));
}
