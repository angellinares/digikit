// A Transfer job that cannot start because another one runs is never dropped: it waits, with a visible line, and starts when the other ends.
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createFakeTransferApp } from '../src/transfer/fake-app.ts';
import { runTransfer } from '../src/transfer/run-transfer.ts';

const settle = () => new Promise((r) => setTimeout(r, 0));

test('a target job asked for during another says what it waits for, and runs when that one ends', async () => {
  const app = createFakeTransferApp();
  let release!: () => void;
  const first = runTransfer(app, 'Installing', () => new Promise<void>((r) => (release = r)));
  await settle();
  assert.equal(app.state.busy(), 'Installing');
  let ran = false;
  void runTransfer(app, 'Deleting', async () => {
    ran = true;
  });
  await settle();
  assert.equal(ran, false, 'not started while the other job runs');
  assert.deepEqual(app.state.waiting(), ['Waiting for Installing to finish… (Deleting next)']);
  release();
  await first;
  await settle();
  assert.equal(ran, true, 'started when the first job ended');
  assert.deepEqual(app.state.waiting(), []);
});
