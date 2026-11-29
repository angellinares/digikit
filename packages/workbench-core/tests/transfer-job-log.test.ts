// Every job writes to the app's Log (env.logJob): a start, its notes as they happen and its result. The pages keep no run lines.
import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { JobLogLine } from '../src/jobs/jobs.ts';
import { createFakeTransferApp } from '../src/transfer/fake-app.ts';
import { runLibrary } from '../src/transfer/run-library.ts';
import { runTransfer } from '../src/transfer/run-transfer.ts';
import type { TransferEnv } from '../src/transfer/env.ts';

const lines = (): { got: JobLogLine[]; env: Partial<TransferEnv> } => {
  const got: JobLogLine[] = [];
  return { got, env: { logJob: (l) => void got.push(l) } };
};

test('a library job logs its start, the library notes as they happen and its result lines', async () => {
  const { got, env } = lines();
  let say!: (t: string | undefined) => void;
  const app = createFakeTransferApp({
    env: {
      ...env,
      library: {
        scan: async () => [],
        read: async () => new Uint8Array(),
        onNote: (l) => ((say = l), () => {}),
      },
    },
  });
  await runLibrary(app, 'Importing hello.dkmod', async () => {
    say('Compiling hello.dkmod for the device');
    return ['Added hello.dkmod'];
  });
  assert.deepEqual(
    got.map((l) => [l.group, l.level, l.text]),
    [
      ['library', 'info', 'Importing hello.dkmod'],
      ['library', 'info', 'Compiling hello.dkmod for the device'],
      ['library', 'info', 'Added hello.dkmod'],
    ],
  );
});

test('a failed library job logs an error line and keeps the page error', async () => {
  const { got, env } = lines();
  const app = createFakeTransferApp({ env });
  await runLibrary(app, 'Importing x.dkmod', async () => {
    throw new Error('no compiler');
  });
  assert.deepEqual(got.at(-1), { group: 'library', level: 'error', text: 'Importing x.dkmod failed: no compiler' });
  assert.equal(app.state.libraryError(), 'no compiler');
});

test('a target job logs its start and a failure at error level, and the page error stays', async () => {
  const runs: TransferEnv extends { logRun(r: infer R): void } ? R[] : never = [];
  const { got, env } = lines();
  const app = createFakeTransferApp({ env: { ...env, logRun: (r) => void runs.push(r) } });
  await runTransfer(app, 'Deleting', async () => {
    throw new Error('refused');
  });
  assert.equal(got[0]?.group, 'target');
  assert.match(got[0]?.text ?? '', /^Deleting on /);
  assert.equal(runs.length, 1);
  assert.ok(runs[0]?.error, 'the result goes to the Log as an error entry (log-core transferEntry)');
  assert.match(app.state.error(), /refused/);
});

test('a job handle writes its progress detail once per change', async () => {
  const { got, env } = lines();
  const app = createFakeTransferApp({ env });
  await app.jobs.runJob('Flashing', { group: 'emulator' }, async (job) => {
    job.progress(0.1, 'Erasing');
    job.progress(0.2, 'Erasing');
    job.note('Writing');
  });
  assert.deepEqual(
    got.map((l) => l.text),
    ['Flashing', 'Erasing', 'Writing'],
  );
});

test('a note the library repeats (it restores the one before a nested step) is logged once', async () => {
  const { got, env } = lines();
  let say!: (t: string | undefined) => void;
  const app = createFakeTransferApp({
    env: {
      ...env,
      library: { scan: async () => [], read: async () => new Uint8Array(), onNote: (l) => ((say = l), () => {}) },
    },
  });
  await runLibrary(app, 'Adding', async () => {
    say('Compiling x.dkmod for a device…');
    say('Building library…');
    say('Compiling x.dkmod for a device…'); // the nested step ended: the library says the earlier note again
    say(undefined);
  });
  assert.deepEqual(
    got.map((l) => l.text),
    ['Adding', 'Compiling x.dkmod for a device…', 'Building library…'],
  );
});
