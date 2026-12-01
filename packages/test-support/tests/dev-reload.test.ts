import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'vitest';
import { RpcError } from '@digi/control-client';
import { cardChange, digestOf, parseStoreEntry, type CardPlan, type PlanDigest } from '../src/dev/card.ts';
import type { DevState } from '../src/dev/kept.ts';
import { buildStale, reloadKept } from '../src/dev/reload.ts';
import { fakeEmu } from './dev-fakes.ts';

const digest = (modules: Record<string, string>, over: Partial<PlanDigest> = {}): PlanDigest => ({
  modules,
  services: {},
  files: {},
  selection: Object.keys(modules),
  ...over,
});

test('parseStoreEntry reads modules, synthetic modules and host files', () => {
  assert.deepEqual(parseStoreEntry('test/sine'), { kind: 'module', id: 'test/sine', select: false });
  assert.deepEqual(parseStoreEntry('test/ui-demo*'), { kind: 'module', id: 'test/ui-demo', select: true });
  assert.deepEqual(parseStoreEntry('synth:HUGE:8000003*'), { kind: 'synth', name: 'HUGE', bss: 8000000, select: true });
  assert.deepEqual(parseStoreEntry('file:out/smp=samples'), { kind: 'file', src: 'out/smp', dest: 'samples' });
  assert.throws(() => parseStoreEntry('synth:HUGE'), /synth:NAME:BSS/);
  assert.throws(() => parseStoreEntry('file:out/smp'), /needs both/);
});

test('cardChange: same bytes do nothing, changed module bytes reload, any other difference boots', () => {
  const a = digest({ 'modules/a.dkm': '1', 'modules/b.dkm': '2' });
  assert.deepEqual(cardChange(a, a, a), { kind: 'none' });
  assert.deepEqual(cardChange(a, a, digest({ 'modules/a.dkm': '9', 'modules/b.dkm': '2' })), {
    kind: 'modules',
    paths: ['modules/a.dkm'],
  });
  const boots = (wanted: PlanDigest) => cardChange(a, a, wanted).kind === 'boot';
  assert.ok(boots(digest({ 'modules/a.dkm': '1' })), 'a module removed');
  assert.ok(boots(digest({ 'modules/a.dkm': '1', 'modules/b.dkm': '2', 'modules/c.dkm': '3' })), 'a module added');
  assert.ok(boots({ ...a, selection: ['modules/b.dkm'] }), 'the selection changed');
  assert.ok(boots({ ...a, services: { 'services/x.dks': '1' } }), 'a service appeared');
  assert.ok(boots({ ...a, files: { 'samples/a.wav': '1' } }), 'a store file appeared');
  assert.equal(cardChange(undefined, a, a).kind, 'boot');
});

test('buildStale builds only the modules whose objects are stale and names those that were rebuilt', async () => {
  const calls: string[][] = [];
  const patchkit = async (args: string[]) => {
    calls.push(args);
    if (args.includes('--status'))
      return { stdout: JSON.stringify({ '/m/a': 'unchanged', '/m/b': 'needs build', '/m/c': 'needs build' }) };
    return { stdout: args[1] === '/m/b' ? 'built x.dko.json' : 'x.dko.json unchanged' };
  };
  const rebuilt = await buildStale(
    { patchkit },
    new Map([
      ['a', '/m/a'],
      ['b', '/m/b'],
      ['c', '/m/c'],
    ]),
  );
  assert.deepEqual(rebuilt, ['b']);
  assert.deepEqual(
    calls.map((c) => c.join(' ')),
    ['build /m/a /m/b /m/c --status', 'build /m/b', 'build /m/c'],
  );
  assert.deepEqual(await buildStale({ patchkit }, new Map()), []);
});

// reloadKept over a fake emulator and real files for the module bytes
function setup(files: Record<string, string>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'digi-reload-'));
  const plan: CardPlan = { modules: [], services: [], files: [] };
  for (const [p, sha] of Object.entries(files)) {
    const file = path.join(dir, path.basename(p));
    fs.writeFileSync(file, `bytes of ${p} ${sha}`);
    plan.modules.push({ path: p, file, sha, id: p, select: true });
  }
  return { plan, wanted: digestOf(plan), done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
const stateOf = (modules: Record<string, string>, over: Partial<DevState> = {}): DevState => {
  const d = digest(modules);
  return { running: d, card: d, bootRunning: d, ...over };
};

test('an unchanged plan only asks dev.reload and keeps the screen', async () => {
  const { plan, wanted, done } = setup({ 'modules/a.dkm': '1' });
  try {
    const emu = fakeEmu();
    const r = await reloadKept(emu, plan, wanted, stateOf({ 'modules/a.dkm': '1' }));
    assert.equal(r.outcome.path, 'none');
    assert.equal(r.outcome.needBoot, undefined);
    assert.deepEqual(emu.calls, ['dev.reload']);
  } finally {
    done();
  }
});

test('a changed content module goes on the card and the runtime reloads it, with no boot', async () => {
  const { plan, wanted, done } = setup({ 'modules/a.dkm': '2', 'modules/b.dkm': '5' });
  try {
    const emu = fakeEmu();
    const r = await reloadKept(emu, plan, wanted, stateOf({ 'modules/a.dkm': '1', 'modules/b.dkm': '5' }));
    assert.equal(r.outcome.path, 'modules');
    assert.deepEqual(r.outcome.modules, ['modules/a.dkm']);
    assert.deepEqual(emu.calls, ['dev.reload', 'put modules/a.dkm 24', 'reload modules/a.dkm']);
    assert.equal(r.state?.card.modules['modules/a.dkm'], '2');
    assert.equal(r.state?.running.modules['modules/a.dkm'], '2');
  } finally {
    done();
  }
});

test('after a byte swap the modules that run are those of the boot, so a module the card already holds is reloaded without a new put', async () => {
  const { plan, wanted, done } = setup({ 'modules/a.dkm': '2' });
  try {
    const emu = fakeEmu();
    emu.reloads = [{ path: 'swap', ranges: 3, bytes: 100, owners: ['core/ui'] }];
    const state = stateOf({ 'modules/a.dkm': '2' }, { bootRunning: digest({ 'modules/a.dkm': '1' }) });
    const r = await reloadKept(emu, plan, wanted, state);
    assert.deepEqual(emu.calls, ['dev.reload', 'reload modules/a.dkm']);
    assert.equal(r.outcome.path, 'modules');
    assert.equal(r.outcome.runtime?.path, 'swap');
  } finally {
    done();
  }
});

test('a boot by dev.reload loads the card as it is mounted', async () => {
  const { plan, wanted, done } = setup({ 'modules/a.dkm': '1' });
  try {
    const emu = fakeEmu();
    emu.reloads = [{ path: 'boot', reason: 'core/runtime changed' }];
    const state = stateOf({ 'modules/a.dkm': '1' }, { running: digest({ 'modules/a.dkm': '0' }) });
    const r = await reloadKept(emu, plan, wanted, state);
    assert.equal(r.outcome.path, 'boot');
    assert.equal(r.outcome.reason, 'core/runtime changed');
    assert.equal(r.outcome.needBoot, undefined);
    assert.deepEqual(emu.calls, ['dev.reload']);
  } finally {
    done();
  }
});

test('a refused reload falls back to a boot and says why; a failed one too', async () => {
  const { plan, wanted, done } = setup({ 'modules/a.dkm': '2' });
  try {
    for (const [field, result, text] of [
      ['refused', -87, /DSP loader holds a module/],
      ['refused', -3, /old module still runs/],
      ['failed', -3, /failed after the old module was removed/],
    ] as const) {
      const emu = fakeEmu();
      emu.moduleResult = { reloaded: [], [field]: [{ path: 'modules/a.dkm', result }] };
      const r = await reloadKept(emu, plan, wanted, stateOf({ 'modules/a.dkm': '1' }));
      assert.match(r.outcome.needBoot ?? '', text);
    }
  } finally {
    done();
  }
});

test('a module added, a service or no record of the card needs a boot', async () => {
  const { plan, wanted, done } = setup({ 'modules/a.dkm': '1', 'modules/b.dkm': '1' });
  try {
    const both = ['modules/a.dkm', 'modules/b.dkm'];
    const had = digest({ 'modules/a.dkm': '1' }, { selection: both });
    const added = await reloadKept(fakeEmu(), plan, wanted, { running: had, card: had, bootRunning: had });
    assert.match(added.outcome.needBoot ?? '', /set of modules changed/);
    const none = fakeEmu();
    const noState = await reloadKept(none, plan, wanted, undefined);
    assert.match(noState.outcome.needBoot ?? '', /no record/);
    assert.deepEqual(none.calls, []);
  } finally {
    done();
  }
});

test('an image with no patch record boots; any other refusal of dev.reload is an error', async () => {
  const { plan, wanted, done } = setup({ 'modules/a.dkm': '1' });
  try {
    const emu = fakeEmu();
    emu.reloads = [new RpcError(4, 'dev.reload: the running image has no patch record')];
    const r = await reloadKept(emu, plan, wanted, stateOf({ 'modules/a.dkm': '1' }));
    assert.match(r.outcome.needBoot ?? '', /no patch record/);
    emu.reloads = [new RpcError(3, 'a job is running')];
    await assert.rejects(reloadKept(emu, plan, wanted, stateOf({ 'modules/a.dkm': '1' })), /a job is running/);
  } finally {
    done();
  }
});
