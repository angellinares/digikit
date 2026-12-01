import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'vitest';
import { lockRunDir, readState, stateOfBoot, stopKept, writeState, type KeptIo } from '../src/dev/kept.ts';
import type { DevRequest } from '../src/dev/request.ts';

const req: DevRequest = { device: 'dn2', target: 'test/ui-demo', store: [], trace: false };

function root(names: string[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'digi-stop-'));
  for (const n of names) fs.mkdirSync(path.join(dir, n));
  return { dir, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('stop ends every kept daemon of the target, whatever its key, and leaves the others alone', async () => {
  const { dir, done } = root([
    'run-devreload-dn2-test_ui-demo-sharc-b11111111',
    'run-devreload-dn2-test_ui-demo-zero-b33333333',
    'run-devreload-dn2-test_ui-demo_x-sharc-b11111111',
    'run-devreload-dt2-test_ui-demo-sharc-b11111111',
  ]);
  try {
    const quit: string[] = [];
    const io: KeptIo = { answers: async () => true, quit: async (d) => void quit.push(path.basename(d)) };
    const stopped = await stopKept(req, io, dir);
    assert.deepEqual(quit.sort(), [
      'run-devreload-dn2-test_ui-demo-sharc-b11111111',
      'run-devreload-dn2-test_ui-demo-zero-b33333333',
    ]);
    assert.equal(stopped.length, 2);
  } finally {
    done();
  }
});

test('stop with no daemon touches nothing: a directory whose daemon is gone is skipped', async () => {
  const { dir, done } = root(['run-devreload-dn2-test_ui-demo-sharc-b11111111']);
  try {
    const io: KeptIo = {
      answers: async () => false,
      quit: async () => {
        throw new Error('nothing to quit');
      },
    };
    assert.deepEqual(await stopKept(req, io, dir), []);
    assert.deepEqual(await stopKept(req, io, path.join(dir, 'missing')), []);
  } finally {
    done();
  }
});

test('calls on one run directory wait for each other; another directory does not wait', async () => {
  const { dir, done } = root(['a', 'b']);
  try {
    const first = await lockRunDir(path.join(dir, 'a'), () => assert.fail('the first lock waited'));
    // the same directory held by a live process: a second call waits, then gives up and leaves the holder intact
    let waited = 0;
    await assert.rejects(
      lockRunDir(path.join(dir, 'a'), () => waited++, 250),
      /did not finish/,
    );
    assert.equal(waited, 1);
    assert.equal(fs.readFileSync(path.join(dir, 'a', 'launcher.lock'), 'utf8'), String(process.pid));
    const other = await lockRunDir(path.join(dir, 'b'), () => assert.fail('another directory waited'));
    other();
    first();
    const again = await lockRunDir(path.join(dir, 'a'), () => assert.fail('a released lock waited'));
    again();
  } finally {
    done();
  }
});

test('the state of a kept daemon is read back, and a missing or broken file is no state', () => {
  const { dir, done } = root([]);
  try {
    const d = { modules: { 'modules/a.dkm': '1' }, services: {}, files: {}, selection: [] };
    assert.equal(readState(dir), undefined);
    writeState(dir, stateOfBoot(d));
    assert.deepEqual(readState(dir), { running: d, card: d, bootRunning: d });
    fs.writeFileSync(path.join(dir, 'dev-state.json'), '{"running":');
    assert.equal(readState(dir), undefined);
  } finally {
    done();
  }
});
