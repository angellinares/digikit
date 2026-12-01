import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'vitest';
import { closureOf, type ModuleManifest } from '../src/emulator/module-manifests.ts';
import { assertDspMode, runDevice, type BootArgs, type DevIo } from '../src/dev/run.ts';
import { describe } from '../src/dev/report.ts';
import { readState } from '../src/dev/kept.ts';
import type { DevRequest } from '../src/dev/request.ts';
import { fakeEmu, type FakeEmu } from './dev-fakes.ts';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'digi-run-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const manifests: Record<string, ModuleManifest> = Object.fromEntries(
  [
    { id: 'core/ui', category: 'core', type: 'framework', objects: [{ place: 'cf.expansion' }] },
    {
      id: 'test/ui-demo',
      category: 'content',
      type: 'tool',
      objects: [{ place: 'cf.expansion' }],
      requires: ['core/ui'],
    },
    { id: 'test/sine', category: 'content', type: 'machine', objects: [{ place: 'dsp.l2' }] },
  ].map((m) => [m.id, { dir: `/m/${m.id}`, requires: [], ...m }]),
);
const read = (id: string) => manifests[id]!;

interface World {
  io: DevIo;
  log: string[];
  patchkit: string[][];
  boots: BootArgs[];
  /** The emulator that `attach` answers with, or undefined for none. */
  running: FakeEmu | undefined;
  unlocked: number;
  /** What the next `patchkit pack` writes: another text is another module file. */
  setPacked(text: string): void;
}

function world(): World {
  const w: World = {
    log: [],
    patchkit: [],
    boots: [],
    running: undefined,
    unlocked: 0,
    setPacked: (v) => void (packed = v),
    io: undefined as unknown as DevIo,
  };
  let packed = 'one';
  w.io = {
    manifest: read,
    patchSets: () => ({ emulator: ['core/ui'] }),
    closure: (roots) => closureOf(roots, read),
    async patchkit(args) {
      w.patchkit.push(args);
      if (args[0] === 'build' && args.includes('--status'))
        return { stdout: JSON.stringify(Object.fromEntries(args.slice(1, -1).map((f) => [f, 'unchanged']))) };
      if (args[0] === 'pack') fs.writeFileSync(args[args.indexOf('-o') + 1]!, `module ${packed}`);
      return { stdout: '' };
    },
    runDirFor: (request, mode) => path.join(dir, `${request.device}-${mode}`),
    workDir: (runDir) => {
      fs.mkdirSync(runDir, { recursive: true });
      return runDir;
    },
    lock: async () => () => void w.unlocked++,
    answers: async () => w.running !== undefined,
    quit: async () => {
      w.log.push('quit');
      w.running = undefined;
    },
    attach: async () => w.running,
    async boot(args) {
      w.boots.push(args);
      w.running = fakeEmu({ dsp: args.dsp });
      return w.running;
    },
    buildCard: async () => '/card.img',
    now: (() => {
      let t = 0;
      return () => (t += 500);
    })(),
    log: (line) => w.log.push(line),
  };
  return w;
}

const request = (over: Partial<DevRequest> = {}): DevRequest => ({
  device: 'dn2',
  target: 'test/ui-demo',
  store: [],
  trace: false,
  ...over,
});
const options = () => ({ steps: [{ action: 'shot', name: 'main' }], out: path.join(dir, 'shots') });

test('the first call boots a kept daemon on the card of the plan and records what it runs', async () => {
  const w = world();
  const report = await runDevice(request(), options(), w.io);
  assert.equal(report.path, 'boot');
  assert.equal(report.reason, 'no kept daemon');
  assert.equal(report.startedDaemon, true);
  assert.equal(report.dsp, 'zero');
  assert.deepEqual(
    w.boots.map((b) => [b.patchSet, b.cardImage, b.dsp]),
    [['emulator', '/card.img', 'zero']],
  );
  assert.deepEqual(
    w.patchkit.map((a) => a[0]),
    ['build', 'pack', 'services'],
  );
  assert.ok(fs.existsSync(path.join(dir, 'shots/dn2/main.png')));
  assert.deepEqual(Object.keys(readState(w.boots[0]!.runDir)!.card.modules), ['modules/tool/test-ui-demo.dkm']);
  assert.ok(w.running!.calls.includes('detach'));
  assert.equal(w.unlocked, 1);
  assert.match(
    describe(report),
    /^dn2: DSP zero \(auto\); boot \(no kept daemon\)\n {4}rebuilt nothing; daemon started;/,
  );
});

test('a second call finds the daemon and reloads the changed module without a boot', async () => {
  const w = world();
  await runDevice(request(), options(), w.io);
  const first = w.running!;
  first.calls.length = 0;
  w.setPacked('two');
  const report = await runDevice(request(), options(), w.io);
  assert.equal(report.path, 'modules');
  assert.deepEqual(report.modules, ['modules/tool/test-ui-demo.dkm']);
  assert.equal(report.startedDaemon, false);
  assert.equal(w.boots.length, 1);
  assert.deepEqual(
    first.calls.filter((c) => !c.startsWith('tap')),
    ['dev.reload', 'put modules/tool/test-ui-demo.dkm 10', 'reload modules/tool/test-ui-demo.dkm', 'detach'],
  );
  assert.equal(
    readState(w.boots[0]!.runDir)!.running.modules['modules/tool/test-ui-demo.dkm'],
    readState(w.boots[0]!.runDir)!.card.modules['modules/tool/test-ui-demo.dkm'],
  );
});

test('a refused reload stops the kept daemon and boots, and the report says why', async () => {
  const w = world();
  await runDevice(request(), options(), w.io);
  const first = w.running!;
  first.moduleResult = { reloaded: [], refused: [{ path: 'modules/tool/test-ui-demo.dkm', result: -87 }] };
  w.setPacked('two');
  const report = await runDevice(request(), options(), w.io);
  assert.equal(report.path, 'boot');
  assert.match(report.fellBack ?? '', /DSP loader holds a module/);
  assert.equal(report.reason, undefined);
  assert.equal(report.startedDaemon, true);
  assert.ok(first.calls.includes('stop'));
  assert.equal(w.boots.length, 2);
});

test('--boot ends the kept daemon and boots clean, without asking it to reload', async () => {
  const w = world();
  await runDevice(request(), options(), w.io);
  const first = w.running!;
  first.calls.length = 0;
  const report = await runDevice(request(), { ...options(), boot: true }, w.io);
  assert.equal(report.path, 'boot');
  assert.equal(report.reason, 'boot forced (--boot)');
  assert.ok(w.log.includes('quit'));
  assert.ok(!first.calls.includes('dev.reload'));
  assert.equal(w.boots.length, 2);
});

test('a runtime that changed is a byte swap of the kept daemon, with the swap in the report', async () => {
  const w = world();
  await runDevice(request(), options(), w.io);
  w.running!.reloads = [{ path: 'swap', ranges: 2, bytes: 640, owners: ['core/ui'], ms: 12 }];
  const report = await runDevice(request(), options(), w.io);
  assert.equal(report.path, 'swap');
  assert.equal(report.runtime?.bytes, 640);
  assert.match(describe(report), /swap 2 ranges 640 bytes \(core\/ui\)/);
  assert.equal(w.boots.length, 1);
});

test('the mode follows the manifests, and a daemon in another mode is an error', async () => {
  const w = world();
  const report = await runDevice(request({ target: 'test/sine' }), options(), w.io);
  assert.equal(report.dsp, 'sharc');
  assert.equal(w.boots[0]!.dsp, 'sharc');
  w.running = fakeEmu({ dsp: 'zero' });
  await assert.rejects(runDevice(request({ target: 'test/sine' }), options(), w.io), /expected DSP sharc/);
  assert.equal(w.unlocked, 2);
  assert.ok(w.running.calls.includes('detach'));
});

test('the status of a daemon must agree with its mode', () => {
  assertDspMode({ dsp: 'zero', audio: null }, 'zero');
  assertDspMode({ dsp: 'sharc', audio: {} }, 'sharc');
  for (const status of [{ dsp: 'zero', audio: {} }, { dsp: 'sharc', audio: null }, {}])
    assert.throws(() => assertDspMode(status, 'zero'), /expected DSP/);
});

test('--require-fresh refuses before any build, reload or stop when a daemon already answers', async () => {
  const w = world();
  await runDevice(request(), options(), w.io);
  const first = w.running!;
  first.calls.length = 0;
  w.patchkit.length = 0;
  await assert.rejects(
    runDevice(request(), { ...options(), requireFresh: true }, w.io),
    /already answers in .*require-fresh/,
  );
  assert.deepEqual(first.calls, []);
  assert.deepEqual(w.patchkit, []);
  assert.ok(!w.log.includes('quit'));
  assert.equal(w.running, first, 'the daemon was left running');
  // with no daemon the call goes through
  w.running = undefined;
  assert.equal((await runDevice(request(), { ...options(), requireFresh: true }, w.io)).startedDaemon, true);
});
