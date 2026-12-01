// The test:changed plan on a synthetic graph: the gate's pairs become one command, the other-device halves a second, and the rig
// preflight line counts both and lists a problem.
import { describe, expect, it } from 'vitest';
import { devicePlan, gateReport, planLines } from '../changed-tests.mjs';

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
    config: { 'test-device--a--dn2': half('dn2', declared), 'test-device--a--dt2': half('dt2') },
    targets: ['test-device--a--dn2', 'test-device--a--dt2'],
  },
  { name: 'patchkit', config: { cli: { outputs: ['{workspaceRoot}/dist/patchkit/patchkit'] } }, targets: ['cli'] },
];
const facts = { cells: new Set(['dn2', 'dt2']), exists: () => false, subjects: new Map() };
const pair = (target) => ({ project: 'p', target });

const smoke = { project: 'gate-device-smoke', target: 'device' };

describe('test:changed device plan', () => {
  const x = pair('test-device--a--dn2');
  const y = pair('test-device--a--dt2');

  it('prints the primary halves as the command now and the rest as merge information', () => {
    const plan = devicePlan({ pairs: [x, y, smoke], primary: 'dn2', projects: projects(), facts });
    expect(plan.now).toBe('pnpm nx:pilot run-many -t test-device--a--dn2 -p p');
    expect(plan.merge).toEqual({ halves: ['p:test-device--a--dt2'], smoke: true });
    const lines = planLines(plan);
    expect(lines[0]).toBe('test:changed: rig preflight: 2 halves, 0 problems');
    expect(lines[2]).toBe('  pnpm nx:pilot run-many -t test-device--a--dn2 -p p');
    expect(lines[3]).toBe(
      'test:changed: at merge, the gate also runs: 1 other-device halves (p:test-device--a--dt2) and the smoke set',
    );
  });

  it('prints no merge line when the gate adds nothing', () => {
    const lines = planLines(devicePlan({ pairs: [x], primary: 'dn2', projects: projects(), facts }));
    expect(lines.join('\n')).not.toMatch(/at merge/);
  });

  it('lists a preflight problem and says when nothing is selected', () => {
    const bad = devicePlan({ pairs: [x], primary: 'dn2', projects: projects('pack:missing'), facts });
    expect(planLines(bad)[0]).toBe('test:changed: rig preflight: 1 halves, 1 problems');
    expect(planLines(bad)[1]).toMatch(/declared pack missing for dn2/);
    const none = devicePlan({ pairs: [], primary: 'dn2', projects: projects(), facts });
    expect(planLines(none)).toContain('test:changed: no primary-device test selected');
  });
});

describe('test:changed gate report', () => {
  it('is one line on a pass', () => {
    expect(gateReport('✔ a:b  at 1 s\n✔ c:d  at 2 s\nProfile\n', '', 0)).toEqual([
      'test:changed: unit and static tasks passed (2 tasks)',
    ]);
  });

  it('keeps the failure block up to the Nx summary and drops the run summary', () => {
    const out = ['✔ a:b', '✖ c:d  at 3 s', '  | Error: boom', 'nx: 1 ok, 1 failed, 3 s', 'gate trace: wall'].join('\n');
    expect(gateReport(out, '', 1)).toEqual([
      '✖ c:d  at 3 s',
      '  | Error: boom',
      'nx: 1 ok, 1 failed, 3 s',
      'test:changed: unit and static tasks FAILED (1 passed)',
    ]);
  });
});
