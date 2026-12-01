// The compiler of an app whose toolchain builds in the background (packages/workbench-core/src/library/wasm/waiting-compiler.ts): over fakes of the look
// at the files and of the build marker.
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { FakeCompiler } from '../src/library/fake-compiler.ts';
import { CompileError, type ModuleCompiler } from '../src/library/module-compiler.ts';
import { WAITING_NOTE, waitingCompiler } from '../src/library/wasm/waiting-compiler.ts';

const compiler = (): ModuleCompiler => new FakeCompiler({ build: () => new Uint8Array() });

function setup(over: { arrivesAfter?: number; buildEnds?: number } = {}) {
  const log = { looks: 0, notes: [] as (string | undefined)[], slept: 0 };
  const have = compiler();
  const provider = waitingCompiler({
    resolve: async () => (over.arrivesAfter !== undefined && log.looks > over.arrivesAfter ? have : undefined),
    building: async () => {
      log.looks++;
      return over.buildEnds === undefined || log.looks <= over.buildEnds;
    },
    note: (t) => log.notes.push(t),
    sleep: async () => void log.slept++,
    waitMs: 5000,
    pollMs: 1000,
  });
  return { provider, log, have };
}

test('waits while the build runs, shows the progress text, then gives the compiler', async () => {
  const { provider, log, have } = setup({ arrivesAfter: 2 });
  assert.equal(await provider(), have);
  assert.ok(log.slept >= 2);
  assert.ok(log.notes.includes(WAITING_NOTE));
  assert.equal(log.notes.at(-1), undefined, 'the text is cleared');
  const slept = log.slept;
  assert.equal(await provider(), have);
  assert.equal(log.slept, slept, 'a compiler once found is kept');
});

test('no build running and no toolchain: the error says to run wb:toolchain', async () => {
  const { provider, log } = setup({ buildEnds: 0 });
  await assert.rejects(
    provider(),
    (e: unknown) => e instanceof CompileError && /mise run wb:toolchain/.test(e.message),
  );
  assert.equal(log.slept, 0);
});

test('a build that outlasts the bound fails instead of waiting for ever', async () => {
  const { provider, log } = setup();
  await assert.rejects(provider(), /still building/);
  assert.equal(log.slept, 5);
});

test('the toolchain may land between the two looks', async () => {
  const log = { n: 0 };
  const have = compiler();
  const provider = waitingCompiler({
    resolve: async () => (++log.n >= 2 ? have : undefined),
    building: async () => false,
  });
  assert.equal(await provider(), have);
});
