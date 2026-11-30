// `mise run test:changed`: what an agent runs while iterating, with nothing to judge (docs/TESTING.md "test:changed").
// 1. The affected unit, host, lint, type and format tasks (`gate.mjs --level test`) against DIGI_GATE_BASE (default origin/main).
// 2. The device halves the merge gate would pick for the same change (primary device plus the rotation slice, as test-subset.mjs), planned and
//    preflighted, not run: printed as one `pnpm nx:pilot run-many` command, the primary device first at a milestone; the halves of the other devices follow
//    as a second command for the milestone after it.
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { configsOf, preflight, problemLine, workspaceFacts } from './rig-preflight.mjs';
import { affectedTasks, baseSelection, invocations, loadProjects, selectedPairs } from './test-subset.mjs';

const idOf = (p) => `${p.project}:${p.target}`;

// The one command for a set of pairs (`invocations` makes one call per target when the cross product is not exact; they join with &&).
export const commandOf = (pairs, projects) =>
  invocations(pairs, projects)
    .map((call) => `pnpm nx:pilot ${call.join(' ')}`)
    .join(' && ');

/**
 * The device plan from two selections of the same change: `primary` (the gate's pairs) and `every` (all devices). `later` is what only
 * `every` has. The rig preflight covers both. Returns `{ run, later, halves, problems }`.
 */
export const devicePlan = ({ primary, every, projects, facts }) => {
  const have = new Set(primary.map(idOf));
  const rest = every.filter((p) => !have.has(idOf(p)));
  const { halves, problems } = preflight([...primary, ...rest].map(idOf), configsOf(projects), facts);
  return {
    run: primary.length ? commandOf(primary, projects) : '',
    later: rest.length ? commandOf(rest, projects) : '',
    halves,
    problems,
  };
};

// The printed lines of a plan: the preflight line (problems listed), then the commands.
export const planLines = (plan) => [
  `test:changed: rig preflight: ${plan.halves.length} halves, ${plan.problems.length} problems`,
  ...plan.problems.map((p) => `  ${problemLine(p)}`),
  ...(plan.run
    ? ['test:changed: device proof at a milestone, primary device first:', `  ${plan.run}`]
    : ['test:changed: no device test selected']),
  ...(plan.later ? ['test:changed: other-device halves, at a later milestone:', `  ${plan.later}`] : []),
];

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
  const gate = spawnSync('node', ['tools/nx/gate.mjs', '--level', 'test'], { cwd: root, stdio: 'inherit' });
  const projects = loadProjects(root);
  const plans = quiet(() => {
    const affected = affectedTasks(base);
    const pairsFor = (allDevices) => {
      const { selection } = baseSelection(root, projects, { base, allDevices });
      return selectedPairs(projects, selection, { base, affected }).pairs;
    };
    return { primary: pairsFor(false), every: pairsFor(true) };
  });
  const plan = devicePlan({ ...plans, projects, facts: workspaceFacts(root, projects) });
  for (const line of planLines(plan)) console.log(line);
  process.exit(gate.status || (plan.problems.length ? 1 : 0));
}
