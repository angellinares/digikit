// The one-key rule (docs/TESTING.md "What a device test's cache key contains"): every device test file takes the narrow key, a
// `mergeTests` file included; the `-all` twins differ from it only in the run environment. The full tier never replays; the smoke set
// runs cached like every other selected task.
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { cellShorts } from '../device-files.mjs';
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

  it('runs the smoke set in the same cached call as the other selected tasks', () => {
    const projects = [
      { name: 'p', targets: ['test-device--x--dn2'] },
      { name: 'gate-device-smoke', targets: ['device'] },
    ];
    const pairs = [
      { project: 'p', target: 'test-device--x--dn2' },
      { project: 'gate-device-smoke', target: 'device' },
    ];
    expect(
      invocations(pairs, projects)
        .flat()
        .filter((arg) => arg.startsWith('--')),
    ).toEqual([]);
  });
});

describe('patchkit key of a device without prebuilt images', () => {
  const holdsKey = (inputs, device) =>
    forDevice(inputs, device).some((i) => i?.dependentTasksOutputFiles === `dist/bytes/patchkit-test-${device}.key`);
  it('is added for a device without an acceptance cell and not for one with it', () => {
    const inputs = [PATCHKIT_IF_NO_IMAGES];
    // `nocell`: a short id with no device file, so no acceptance cell
    expect(holdsKey(inputs, 'nocell')).toBe(true);
    for (const cell of cellShorts()) expect(holdsKey(inputs, cell)).toBe(false);
  });

  it('is left out of the halves of every device with prebuilt images', () => {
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
    expect(has('test-device--st', 'st')).toBe(false);
    expect(has('test-device--dn2', 'dn2')).toBe(false);
  });
});
