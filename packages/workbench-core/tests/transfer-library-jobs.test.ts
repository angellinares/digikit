// The library side of Transfer is local work: a device read in progress, a hung one or no target never holds, refuses or drops it.
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createFakeTransferApp } from '../src/transfer/fake-app.ts';
import { readLibrary } from '../src/transfer/read-library.ts';
import { runLibrary } from '../src/transfer/run-library.ts';
import { runTransfer } from '../src/transfer/run-transfer.ts';
import type { TransferEnv } from '../src/transfer/env.ts';

const settle = () => new Promise((r) => setTimeout(r, 0));
const device = 'digitakt2';
/** A library of one package that did not compile: a row without reading a .dkm. */
const library = (): TransferEnv['library'] => ({
  scan: async () => [
    { path: 'modules/x.dkm', size: 0, compileFailed: { id: 'a/x', version: '1', group: 'Tools', log: 'bad' } },
  ],
  read: async () => new Uint8Array(),
});
const offline = () => createFakeTransferApp({ env: { library: library() } });

test('Import runs while a device read is in progress, shows its result and reads the library again', async () => {
  const added: string[] = [];
  const app = createFakeTransferApp({
    env: { library: { ...library(), addFiles: async (f) => (added.push(...f.map((x) => x.name)), ['Added x.dkmod']) } },
  });
  app.state.setBrowseDevice(device);
  void runTransfer(app, 'Reading', () => new Promise<void>(() => {}));
  await settle();
  assert.equal(app.state.busy(), 'Reading');
  await runLibrary(app, 'Adding', async () => app.env.library.addFiles!([{ name: 'x.dkmod', data: new Uint8Array() }]));
  assert.deepEqual(added, ['x.dkmod']);
  assert.deepEqual(app.state.libraryMessage(), { text: 'Added x.dkmod', error: false });
  assert.equal(app.state.libraryBusy(), '');
  assert.equal(app.state.lastView()?.modules.length, 1, 'the library list was read again');
  assert.equal(app.state.busy(), 'Reading', 'the device read is untouched');
});

test('with no device (the target gone), the library lists, imports and fails readably', async () => {
  const app = offline();
  app.state.setBrowseDevice(device);
  await readLibrary(app);
  assert.deepEqual(
    app.state.lastView()?.modules.map((r) => r.id),
    ['a/x'],
  );
  await runLibrary(app, 'Adding', async () => {
    throw new Error('Only .dkm and .dkmod files can be added.');
  });
  assert.deepEqual(app.state.libraryMessage(), { text: 'Only .dkm and .dkmod files can be added.', error: true });
  assert.equal(app.state.lastView()?.modules.length, 1, 'the list stays');
  await runLibrary(app, 'Adding', async () => ['ok']);
  assert.equal(app.state.libraryMessage()?.error, false);
});

test('a device read that never settles does not hold the library list', async () => {
  const app = offline();
  app.state.setBrowseDevice(device);
  void runTransfer(app, 'Reading', () => new Promise<void>(() => {}));
  await settle();
  await readLibrary(app);
  assert.equal(app.state.lastView()?.modules.length, 1);
  assert.equal(app.state.busy(), 'Reading', 'still waiting for the device');
});

test('a library job asked for during another waits in sight and then runs', async () => {
  const app = offline();
  app.state.setBrowseDevice(device);
  let release!: () => void;
  const first = runLibrary(app, 'Adding', () => new Promise<void>((r) => (release = r)));
  await settle();
  let ran = false;
  void runLibrary(app, 'Removing', async () => void (ran = true));
  await settle();
  assert.equal(ran, false);
  assert.deepEqual(app.state.waiting(), ['Waiting for Adding to finish… (Removing next)']);
  release();
  await first;
  await settle();
  assert.equal(ran, true);
  assert.deepEqual(app.state.waiting(), []);
});
