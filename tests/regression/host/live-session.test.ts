import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import type { Device } from '@digi/test-support';
import { FIRMWARE } from '../runtime/devices.ts';
import { liveSessionFiles } from '../runtime/rig/live-session.ts';

const device = Object.keys(FIRMWARE)[0] as Device;
let root: string;
beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'digi-live-session-'));
  const binary = path.join(root, 'git', 'emud-cache', device, 'testkey', 'digi-emud');
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  vi.stubEnv(`DIGI_EMUD_${device.toUpperCase()}`, binary);
  vi.stubEnv('DIGI_SNAP_STORE', path.join(root, 'snaps'));
});
afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

test('every live session shares the snapshot store; only a temporary one gets its own run dir', () => {
  const cached = liveSessionFiles(device, 'cached');
  const temporary = liveSessionFiles(device, 'temporary');
  expect(cached.snapshotDir).toBe(path.join(root, 'snaps', 'testkey', device));
  expect(temporary.snapshotDir).toBe(cached.snapshotDir);
  expect(cached.runDir).toBeDefined();
  expect(temporary.runDir).toBeUndefined();
});

test('a blank card leaves the card to the daemon', () => {
  expect(liveSessionFiles(device, 'temporary', { blank: true }).cardImage).toBeUndefined();
  expect(liveSessionFiles(device, 'temporary').cardImage).toBeTypeOf('function');
});

test('a temporary session does not claim the cached run dir', async () => {
  vi.resetModules();
  const claim = vi.fn();
  vi.doMock('../runtime/devices.ts', async (original) => {
    const real = await original<typeof import('../runtime/devices.ts')>();
    return { ...real, cachedRunDir: claim };
  });
  try {
    const { liveSessionFiles: files } = await import('../runtime/rig/live-session.ts');
    files(device, 'temporary');
    expect(claim).not.toHaveBeenCalled();
  } finally {
    vi.doUnmock('../runtime/devices.ts');
  }
});
