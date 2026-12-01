import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { Session } from '@digi/test-support';
import { devicesOf } from '../runtime/devices.ts';
import { resolveImage } from '../runtime/rig/image.ts';
import { LifetimeSafetyWatch } from '../runtime/rig/lifetime-safety-watch.ts';
import { resolveRigOptions, type RigFacts } from '../runtime/rig/rig-defaults.ts';
import { runtimeRig, type RigSteps } from '../runtime/rig/runtime-rig.ts';
import { isSetupOnlyStop } from '@digi/test-support/rig/setup-only';
import { RuntimeClaims } from '../runtime/runtime-claims.ts';
import type { PatchExec } from '../runtime/runtime-plan.ts';

// two known devices, the first with prebuilt images and a DSP, the second with neither
const [prebuilt, building] = devicesOf(() => true);
const facts: RigFacts = {
  plan: (d, r) => ({
    image: d === prebuilt ? 'listed' : 'patchExec',
    dsp: d === prebuilt ? r.dsp : 'cold',
    patchSet: r.patchSet ?? 'emulator',
  }),
  fxSlots: (d) => (d === prebuilt ? 4 : 2),
};
const resolve = (d: typeof prebuilt, r?: Parameters<typeof resolveImage>[1]) =>
  resolveImage(d!, r, facts.plan(d!, { patchSet: r && 'patchSet' in r ? r.patchSet : undefined }));

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'digi-rig-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

test('a device with prebuilt images takes the requested image source', () => {
  expect(resolve(prebuilt, { kind: 'listed', roots: ['a/b/c'], symbols: ['X'] })).toEqual({
    source: 'listed',
    roots: ['a/b/c'],
    patchSet: 'emulator',
    symbols: ['DKRT_BOOT', 'X'],
    hasRuntime: true,
  });
  expect(resolve(prebuilt, { kind: 'daemon', patchSet: 'p' })).toMatchObject({
    source: 'daemon',
    patchSet: 'p',
    symbols: [],
  });
  expect(resolve(prebuilt, { kind: 'plain' })).toMatchObject({ hasRuntime: false, symbols: [] });
});

test('a listed image keeps its patch set and plans each symbol once', () => {
  expect(resolve(prebuilt, { kind: 'listed', patchSet: 'p', symbols: ['DKRT_HOST_DIR', 'X'] })).toMatchObject({
    source: 'listed',
    patchSet: 'p',
    symbols: ['DKRT_BOOT', 'DKRT_HOST_DIR', 'X'],
  });
});

test('a device without prebuilt images builds its own image and ignores the roots', () => {
  const resolved = resolve(building, { kind: 'listed', roots: ['a/b/c'] });
  expect(resolved.source).toBe('patchExec');
  expect(resolved.roots).toBeUndefined();
  expect(resolved.exec).toBeUndefined();
  expect(resolve(building, { kind: 'daemon' }).source).toBe('daemon');
  const own: PatchExec = async () => ({ stdout: '', stderr: '' });
  expect(resolve(building, { kind: 'patchExec', exec: own }).exec).toBe(own);
});

test('rig options default from the device data and the lifecycle', () => {
  const a = resolveRigOptions(prebuilt!, {}, facts);
  expect(a).toMatchObject({
    dsp: 'zero',
    lifecycle: 'reusable',
    runDir: 'claimed',
    answerBootWindow: true,
    fxSlots: 4,
    replay: 'refuse',
    safety: { policy: 'default', storeExtra: [], uploads: false, faults: false },
  });
  expect(resolveRigOptions(prebuilt!, { dsp: 'sharc' }, facts).dsp).toBe('sharc');
  expect(resolveRigOptions(building!, { dsp: 'sharc' }, facts)).toMatchObject({ dsp: 'cold', fxSlots: 2 });
  expect(resolveRigOptions(prebuilt!, { cards: { initial: 'small' }, dsp: 'sharc' }, facts).dsp).toBe('cold');
  for (const o of [{ mirror: true }, { fresh: true }, { lifecycle: 'fresh' as const, mirror: true }])
    expect(resolveRigOptions(prebuilt!, o, facts).runDir).toBe('temporary');
  expect(resolveRigOptions(prebuilt!, { lifecycle: 'fresh' }, facts).runDir).toBe('cached');
  expect(resolveRigOptions(prebuilt!, { hold: true }, facts).answerBootWindow).toBe(false);
});

test('the lifetime watch notes the claims at a case end and checks with them after close', async () => {
  const claims = new RuntimeClaims();
  const note = vi.spyOn(claims, 'note').mockResolvedValue();
  vi.spyOn(claims, 'all').mockReturnValue([[0x10, 0x20]]);
  const check = vi.fn().mockReturnValue({ pass: true });
  const watch = new LifetimeSafetyWatch({
    device: prebuilt!,
    watchOutput: path.join(dir, 'writewatch.jsonl'),
    artifacts: dir,
    policy: 'fx-kit',
    storeExtra: [7],
    claims,
    check,
  });
  const session = { status: async () => ({ epoch: 3 }) } as unknown as Session;
  const plan = { symbols: {} } as never;
  await watch.endCase(session, plan);
  expect(note).toHaveBeenCalledWith(session, plan);
  watch.addOverlay('case-1.overlay.bin');
  watch.addCardServices(['fx']);
  watch.allowStoreWrites([9]);
  watch.afterClose();
  expect(check).toHaveBeenCalledWith(
    prebuilt,
    path.join(dir, 'writewatch.jsonl'),
    ['case-1.overlay.bin'],
    1,
    'fx-kit',
    [7, 9],
    ['fx'],
    [[0x10, 0x20]],
  );
  expect(fs.readdirSync(dir).some((f) => f.includes('lifetime-safety'))).toBe(true);
});

test('a watch always has claims: the default store is a RuntimeClaims', () => {
  const check = vi.fn().mockReturnValue({ pass: true });
  new LifetimeSafetyWatch({
    device: prebuilt!,
    watchOutput: dir,
    artifacts: dir,
    policy: 'default',
    check,
  }).afterClose();
  expect(check.mock.calls[0]![7]).toEqual([]);
});

function fakeSteps(over: Partial<RigSteps> = {}) {
  const close = vi.fn(async () => {});
  const session = { close, writtenSnapshots: [] } as unknown as Session;
  const stop = vi.fn();
  const release = vi.fn();
  const steps: RigSteps = {
    replayRequested: () => false,
    setupOnly: () => false,
    prepareCards: async () => {},
    claimRunDir: () => ({ dir: dir, snapshotDir: dir, release }),
    makeArtifacts: () => dir,
    prepareImage: async () => undefined,
    startSession: async ({ onSession }) => {
      onSession(session);
      return session;
    },
    startWatchdog: () => ({ stop, tripped: undefined }),
    ...over,
  };
  return { steps, close, stop, release };
}

test('a rig closes once however often it is closed, and releases its run dir clean', async () => {
  const { steps, close, stop, release } = fakeSteps();
  const rig = runtimeRig(prebuilt!, 'scope', { image: { kind: 'daemon' } }, steps);
  await rig.start();
  await Promise.all([rig.close(), rig.close()]);
  await rig.close();
  expect(close).toHaveBeenCalledTimes(1);
  expect(stop).toHaveBeenCalledTimes(1);
  expect(release).toHaveBeenCalledWith(false);
});

test('a rig that never started closes to nothing', async () => {
  const { steps, close } = fakeSteps();
  const rig = runtimeRig(prebuilt!, 'scope', { image: { kind: 'daemon' } }, steps);
  await rig.close();
  expect(close).not.toHaveBeenCalled();
});

test('a failed start stops the watchdog, closes the daemon and gives the run dir back as failed', async () => {
  const { steps, close, stop, release } = fakeSteps({
    startSession: async ({ onSession }) => {
      onSession({ close: async () => {}, writtenSnapshots: [] } as unknown as Session);
      throw new Error('boot failed');
    },
  });
  const rig = runtimeRig(prebuilt!, 'scope', { image: { kind: 'daemon' } }, steps);
  await expect(rig.start()).rejects.toThrow('boot failed');
  expect(stop).toHaveBeenCalledTimes(1);
  expect(release).toHaveBeenCalledWith(true);
  expect(close).not.toHaveBeenCalled();
  await rig.close();
});

test('setup-only mode runs the image and card setup, starts no daemon and stops with SetupOnlyStop', async () => {
  const order: string[] = [];
  const startSession = vi.fn();
  const startWatchdog = vi.fn();
  const { steps, release } = fakeSteps({
    setupOnly: () => true,
    prepareImage: async () => void order.push('image') as undefined,
    prepareCards: async () => void order.push('cards'),
    startSession,
    startWatchdog,
  });
  const rig = runtimeRig(prebuilt!, 'scope', { image: { kind: 'daemon' } }, steps);
  await expect(rig.start()).rejects.toSatisfy(isSetupOnlyStop);
  expect(order).toEqual(['image', 'cards']);
  expect(startSession).not.toHaveBeenCalled();
  expect(startWatchdog).not.toHaveBeenCalled();
  expect(release).toHaveBeenCalledWith(true);
  await rig.close();
});

test('a trace replay refuses a rig that does not serve it, before any run dir is claimed', async () => {
  const claimRunDir = vi.fn();
  const { steps } = fakeSteps({ replayRequested: () => true, claimRunDir });
  const rig = runtimeRig(prebuilt!, 'scope', { image: { kind: 'daemon' } }, steps);
  await expect(rig.start()).rejects.toThrow('DIGI_REPLAY');
  expect(claimRunDir).not.toHaveBeenCalled();
});

test('a fresh rig serves a trace replay without starting a daemon, and only a fresh rig has a fresh()', () => {
  const claimRunDir = vi.fn();
  const { steps } = fakeSteps({ replayRequested: () => true, claimRunDir });
  const serving = runtimeRig(
    prebuilt!,
    'scope',
    { lifecycle: 'fresh', image: { kind: 'daemon' }, replay: 'serve' },
    steps,
  );
  expect(serving.replaying).toBe(true);
  expect(serving.fresh().replayed).toBe(true);
  expect(claimRunDir).not.toHaveBeenCalled();
  expect(() => runtimeRig(prebuilt!, 'scope', { image: { kind: 'daemon' } }, steps).fresh()).toThrow('fresh()');
});

test('a rig serving a trace refuses to start a daemon, and a fresh rig has no preset cards', async () => {
  const { steps } = fakeSteps({ replayRequested: () => true });
  const rig = runtimeRig(prebuilt!, 'scope', { lifecycle: 'fresh', image: { kind: 'daemon' }, replay: 'serve' }, steps);
  await expect(rig.start()).rejects.toThrow('serves the trace');
  expect(() => resolveRigOptions(prebuilt!, { lifecycle: 'fresh', cards: { initial: 'small' } }, facts)).toThrow(
    'live card',
  );
});

test('a plain image keeps its roots and runner, and the daemon image needs no device with prebuilt images', () => {
  const own: PatchExec = async () => ({ stdout: '', stderr: '' });
  expect(resolve(prebuilt, { kind: 'plain', roots: ['a'] })).toMatchObject({
    source: 'listed',
    roots: ['a'],
    hasRuntime: false,
  });
  expect(resolve(building, { kind: 'plain', exec: own })).toMatchObject({
    source: 'patchExec',
    exec: own,
    hasRuntime: false,
  });
});
