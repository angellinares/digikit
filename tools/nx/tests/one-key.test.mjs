// The one-key rule (docs/TESTING.md "What a device test's cache key contains"): every device test file takes the narrow key and
// no `-all` twin exists. The full tier runs `test-device` itself, never replays, and the smoke set never replays.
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
const importInputs = () => [];

describe('uncached runs', () => {
  it('runs the full tier with DIGIKIT_TIER=full and no cache replay', () => {
    expect(fullTierFlags(TIERS.full)).toEqual({ flags: ['--skip-nx-cache'], env: { DIGIKIT_TIER: 'full' } });
    expect(fullTierFlags(TIERS.merge)).toEqual({ flags: [], env: {} });
    expect(TIERS.full.targets).toContain('test-device');
    expect(TIERS.full.targets).not.toContain('test-device-all');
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
