import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'vitest';
import {
  daemonIdentity,
  isKeptNameOf,
  keptRunDirs,
  resolveTarget,
  runDirName,
  slugOf,
  type DevRequest,
} from '../src/dev/request.ts';
import type { ModuleManifest } from '../src/emulator/module-manifests.ts';

const req = (over: Partial<DevRequest> = {}): DevRequest => ({
  device: 'dn2',
  target: 'test/ui-demo',
  store: [],
  trace: false,
  ...over,
});

test('a request names its run directory: device, slug, mode and the key of the daemon binary', () => {
  assert.equal(runDirName(req(), 'sharc', 'ab12cd34'), 'run-devreload-dn2-test_ui-demo-sharc-bab12cd34');
  assert.equal(
    runDirName(req({ target: 'emulator', store: ['test/ui-demo*'], trace: true }), 'zero', ''),
    'run-devreload-dn2-emulator+store-test_ui-demo_+trace-zero',
  );
  assert.equal(slugOf(req({ target: 'a,b', store: ['synth:X:8'] })), 'a_b+store-synth_X_8');
});

test('the modes and the daemon builds have separate kept daemons', () => {
  assert.notEqual(runDirName(req(), 'zero', 'k1'), runDirName(req(), 'sharc', 'k1'));
  assert.notEqual(runDirName(req(), 'sharc', 'k1'), runDirName(req(), 'sharc', 'k2'));
});

test('a kept daemon is found whatever its key or mode, and only for this device, target and variant', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'digi-kept-'));
  try {
    const mine = [
      'run-devreload-dn2-test_ui-demo-sharc-b11111111',
      'run-devreload-dn2-test_ui-demo-sharc-b22222222',
      'run-devreload-dn2-test_ui-demo-zero-b33333333',
      'run-devreload-dn2-test_ui-demo-sharc', // from before the key
      'run-devreload-dn2-test_ui-demo', // from before the mode
    ];
    const others = [
      'run-devreload-dn2-test_ui-demo_x-sharc-b11111111', // another target
      'run-devreload-dt2-test_ui-demo-sharc-b11111111', // another device
      'run-devreload-dn2-test_ui-demo+trace-sharc-b11111111', // another variant
    ];
    for (const name of [...mine, ...others]) fs.mkdirSync(path.join(root, name));
    fs.writeFileSync(path.join(root, 'run-devreload-dn2-test_ui-demo-file'), '');
    assert.deepEqual(
      keptRunDirs(req(), root).map((d) => path.basename(d)),
      [...mine].sort(),
    );
    assert.equal(isKeptNameOf(others[0]!, req()), false);
    assert.deepEqual(keptRunDirs(req(), path.join(root, 'missing')), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a kept daemon is reused only by the same binary and core library; a missing binary has no key', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'digi-ident-'));
  try {
    const [oldBin, newBin, core] = ['old-emud', 'new-emud', 'core'].map((n) => path.join(dir, n));
    fs.writeFileSync(oldBin!, 'old build');
    fs.writeFileSync(newBin!, 'a newer, larger build');
    fs.writeFileSync(core!, 'core one');
    const kept = daemonIdentity(oldBin, core);
    assert.equal(daemonIdentity(oldBin, core), kept);
    fs.writeFileSync(core!, 'core two, rebuilt');
    const afterCore = daemonIdentity(oldBin, core);
    assert.notEqual(afterCore, kept);
    const afterBinary = daemonIdentity(newBin, core);
    assert.ok(![kept, afterCore].includes(afterBinary));
    assert.equal(daemonIdentity(path.join(dir, 'absent'), core), '');
    assert.equal(daemonIdentity(undefined), '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const manifest = (id: string, category: string): ModuleManifest => ({
  id,
  dir: id,
  category,
  requires: [],
  objects: [],
});
const read = (id: string): ModuleManifest => manifest(id, id.startsWith('core/') ? 'core' : 'content');
const sets = { emulator: ['core/ui', 'core/rows'], sample: ['core/ui'] };
const closure = (roots: readonly string[]) => [...roots];

test('a target is a patch set, or module ids: core ids must be in the base set, the others go on the card', () => {
  assert.deepEqual(resolveTarget('sample', sets, read, closure), {
    patchSet: { name: 'sample', roots: ['core/ui'] },
    cardModules: [],
  });
  assert.deepEqual(resolveTarget('example/pluck,core/ui', sets, read, closure), {
    patchSet: { name: 'emulator', roots: ['core/ui', 'core/rows'] },
    cardModules: ['example/pluck'],
  });
  assert.throws(() => resolveTarget('core/other', sets, read, closure), /does not contain/);
  assert.throws(() => resolveTarget(',', sets, read, closure), /needs a patch set or module ids/);
});
