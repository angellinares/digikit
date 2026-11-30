// The test:changed plan on a synthetic graph: the gate's pairs become one command, the other-device halves a second, and the rig
// preflight line counts both and lists a problem.
import { describe, expect, it } from 'vitest';
import { devicePlan, planLines } from '../changed-tests.mjs';

const half = (device, declared = '') => ({
  executor: 'nx:run-commands',
  dependsOn: ['patchkit:cli'],
  options: {
    command: 'pnpm test ../../p/a.device.test.ts',
    env: { DIGI_DEVICE: device, DIGI_PATCHKIT_LIVE: '1', DIGI_DECLARED_ARTIFACTS: declared },
  },
});
const projects = (declared) => [
  {
    name: 'p',
    config: { 'test-device--a--devx': half('devx', declared), 'test-device--a--devy': half('devy') },
    targets: ['test-device--a--devx', 'test-device--a--devy'],
  },
  { name: 'patchkit', config: { cli: { outputs: ['{workspaceRoot}/dist/patchkit/patchkit'] } }, targets: ['cli'] },
];
const facts = { cells: new Set(['devx', 'devy']), exists: () => false, subjects: new Map() };
const pair = (target) => ({ project: 'p', target });

describe('test:changed device plan', () => {
  const primary = [pair('test-device--a--devx')];
  const every = [...primary, pair('test-device--a--devy')];

  it('prints the primary halves as one command and the other devices as a second', () => {
    const plan = devicePlan({ primary, every, projects: projects(), facts });
    expect(plan.run).toBe('pnpm nx:pilot run-many -t test-device--a--devx -p p');
    expect(plan.later).toBe('pnpm nx:pilot run-many -t test-device--a--devy -p p');
    expect(planLines(plan)[0]).toBe('test:changed: rig preflight: 2 halves, 0 problems');
  });

  it('prints no second command when every device is already selected', () => {
    const plan = devicePlan({ primary: every, every, projects: projects(), facts });
    expect(plan.later).toBe('');
    expect(planLines(plan).join('\n')).not.toMatch(/other-device/);
  });

  it('lists a preflight problem and says when nothing is selected', () => {
    const bad = devicePlan({ primary, every: primary, projects: projects('pack:missing'), facts });
    expect(planLines(bad)[0]).toBe('test:changed: rig preflight: 1 halves, 1 problems');
    expect(planLines(bad)[1]).toMatch(/declared pack missing for devx/);
    const none = devicePlan({ primary: [], every: [], projects: projects(), facts });
    expect(planLines(none)).toContain('test:changed: no device test selected');
  });
});
