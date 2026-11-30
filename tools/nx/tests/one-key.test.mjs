// The one-key rule (docs/TESTING.md "What a device test's cache key contains"): every device test file takes the narrow key, a
// `mergeTests` file included; the `-all` twins differ from it only in the run environment. The full tier never replays and the
// smoke set never replays.
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { deviceTargets } from '../device-tests.mjs';
import { forDevice, PATCHKIT_IF_NO_IMAGES } from '../device-test-keys.mjs';
import { fullTierFlags, TIERS } from '../gate.mjs';
import { invocations } from '../test-subset.mjs';

const base = resolve(fileURLToPath(import.meta.url), '../../../..');
const root = 'tests/regression/runtime';
const recs = [{ files: ['a.device.test.ts', 'b.device.test.ts'], devices: ['dn2'] }];
const importInputs = () => [];
const targets = (opts) =>
  deviceTargets(
    'test-device',
    root,
    ['a.device.test.ts', 'b.device.test.ts'],
    recs,
    null,
    importInputs,
    () => [],
    false,
    {
      base,
      own: [],
      services: new Set(),
      subjects: [],
      subjectRoots: {},
      projectDevices: ['dn2'],
      ...opts,
    },
  );
const key = (t) => JSON.stringify(t.inputs.filter((i) => !(i && i.env === 'DIGI_DEVICE')));

describe('one key per file', () => {
  it('gives a former merge file the narrow inputs', () => {
    const plain = targets({ twin: true, mergeTests: [] });
    const merged = targets({ twin: true, mergeTests: ['a.device.test.ts'] });
    expect(key(merged['test-device--a--dn2'])).toBe(key(plain['test-device--a--dn2']));
    expect(key(merged['test-device--b--dn2'])).toBe(key(plain['test-device--b--dn2']));
  });

  it('gives the -all twin the inputs of the narrow target and the full tier env', () => {
    const t = targets({ twin: true, mergeTests: ['a.device.test.ts'] });
    for (const f of ['a', 'b']) {
      const narrow = t[`test-device--${f}--dn2`];
      const twin = t[`test-device-all--${f}--dn2`];
      expect(key(twin)).toBe(key(narrow));
      expect(twin.options.env.DIGIKIT_TIER).toBe('full');
      expect(narrow.options.env.DIGIKIT_TIER).toBeUndefined();
    }
  });
});

describe('uncached runs', () => {
  it('runs the full tier with DIGIKIT_TIER=full and no cache replay', () => {
    expect(fullTierFlags(TIERS.full)).toEqual({ flags: ['--skip-nx-cache'], env: { DIGIKIT_TIER: 'full' } });
    expect(fullTierFlags(TIERS.merge)).toEqual({ flags: [], env: {} });
  });

  it('runs the smoke halves uncached after their dependencies, which stay cached', () => {
    const projects = [
      { name: 'p', targets: ['test-device--x--dn2'] },
      { name: 'q', targets: ['pack', 'test-device--live--dn2'] },
      {
        name: 'gate-device-smoke',
        targets: ['device'],
        targetDeps: { device: [{ projects: ['q'], target: 'test-device--live--dn2' }] },
      },
    ];
    const pairs = [
      { project: 'p', target: 'test-device--x--dn2' },
      { project: 'gate-device-smoke', target: 'device' },
    ];
    const calls = invocations(pairs, projects, [{ project: 'q', target: 'pack' }]);
    const flags = (c) => c.filter((a) => a.startsWith('--'));
    expect(calls.map(flags)).toEqual([[], ['--skip-nx-cache', '--exclude-task-dependencies']]);
    expect(calls[1].slice(0, 5)).toEqual(['run-many', '-t', 'test-device--live--dn2', '-p', 'q']);
    expect(calls[0][2].split(',')).toContain('pack');
    expect(
      invocations([pairs[0]], projects)
        .flat()
        .filter((a) => a.startsWith('--')),
    ).toEqual([]);
  });
});

describe('patchkit key of a device without prebuilt images', () => {
  const holdsKey = (inputs, device) =>
    forDevice(inputs, device).some((i) => i?.dependentTasksOutputFiles === `dist/bytes/patchkit-test-${device}.key`);
  it('is added for a device without ready_dir and not for one with it', () => {
    const inputs = [PATCHKIT_IF_NO_IMAGES];
    expect(holdsKey(inputs, 'st')).toBe(true);
    expect(holdsKey(inputs, 'dn2')).toBe(false);
    expect(holdsKey(inputs, 'dt2')).toBe(false);
  });

  it('reaches the halves of a file by device', () => {
    const t = deviceTargets(
      'test-device',
      root,
      ['a.device.test.ts'],
      [{ files: ['a.device.test.ts'], devices: ['dn2', 'st'] }],
      null,
      importInputs,
      () => [],
      false,
      {
        base,
        own: [],
        services: new Set(),
        subjects: [],
        subjectRoots: {},
        projectDevices: ['dn2', 'st'],
      },
    );
    const has = (half, device) =>
      t[half].inputs.some((i) => i?.dependentTasksOutputFiles === `dist/bytes/patchkit-test-${device}.key`);
    expect(has('test-device--st', 'st')).toBe(true);
    expect(has('test-device--dn2', 'dn2')).toBe(false);
  });
});
