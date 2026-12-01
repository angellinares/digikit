import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'vitest';
import {
  lockRunDir,
  quitDaemon,
  readState,
  stateOfBoot,
  stopKept,
  writeState,
  type KeptIo,
  type QuitDeps,
} from '../src/dev/kept.ts';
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

const quitDeps = (over: Partial<QuitDeps> = {}): QuitDeps & { sent: string[]; waited: number[] } => {
  const d = {
    sent: [] as string[],
    waited: [] as number[],
    discovery: () => ({ pid: 4242, socket: '/r/4242.sock' }) as { pid?: unknown; socket?: unknown } | undefined,
    send: async (socket: string) => void d.sent.push(socket),
    gone: async (pid: number) => void d.waited.push(pid),
    self: 1,
    ...over,
  };
  return d;
};

test('quit asks the daemon of the record over its socket and waits for its pid', async () => {
  const d = quitDeps();
  await quitDaemon('/r', d);
  assert.deepEqual([d.sent, d.waited], [['/r/4242.sock'], [4242]]);
});

test('quit accepts the temporary-folder socket the daemon uses when the run directory path is too long', async () => {
  const d = quitDeps({ discovery: () => ({ pid: 4242, socket: '/var/T/digi-4242.sock' }) });
  await quitDaemon('/r', d);
  assert.deepEqual([d.sent, d.waited], [['/var/T/digi-4242.sock'], [4242]]);
  await assert.rejects(
    quitDaemon('/r', quitDeps({ discovery: () => ({ pid: 4242, socket: '/var/T/digi-9.sock' }) })),
    /cannot identify/,
  );
});

test('quit refuses a record that does not name this directory daemon, and signals nothing', async () => {
  for (const record of [
    { pid: 4242, socket: '/other/4242.sock' },
    { pid: 4242, socket: '/r/9.sock' },
    { pid: 1, socket: '/r/1.sock' }, // this process
    { pid: -5, socket: '/r/-5.sock' },
    { pid: '4242', socket: '/r/4242.sock' },
    {},
  ]) {
    const d = quitDeps({ discovery: () => record });
    await assert.rejects(quitDaemon('/r', d), /cannot identify the daemon/);
    assert.deepEqual([d.sent, d.waited], [[], []]);
  }
});

test('a quit that gets no answer is bounded, reported, and leaves the daemon running', async () => {
  let limit = 0;
  const d = quitDeps({
    send: async (_s, ms) => {
      limit = ms;
      throw new Error(`no answer to quit within ${ms} ms`);
    },
  });
  await assert.rejects(quitDaemon('/r', d), /could not stop the daemon \(pid 4242\).*left running/);
  assert.ok(limit > 0 && limit <= 10_000);
  assert.deepEqual(d.waited, []);
});

test('a daemon that does not exit in time is reported, never killed or replaced', async () => {
  const d = quitDeps({
    gone: async () => {
      throw new Error('did not exit');
    },
  });
  await assert.rejects(quitDaemon('/r', d), /did not stop within \d+ ms; it was left running/);
});
