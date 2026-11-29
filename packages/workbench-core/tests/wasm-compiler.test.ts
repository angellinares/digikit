// WasmModuleCompiler (src/library/wasm/wasm-compiler.ts): the messages to the worker, one worker for all compiles, one compile at a time, and how
// failures reach the caller. The worker is a function of the test (workers-fake.ts); the real toolchain is not loaded.
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { CompileError } from '../src/library/module-compiler.ts';
import type { CompileReply, CompileRequest } from '../src/library/wasm/compile-protocol.ts';
import { WasmModuleCompiler, wasmModuleCompilerIfAvailable } from '../src/library/wasm/wasm-compiler.ts';
import { EMPTY_WASM, memoryWasmSource } from '../src/wasm-source.ts';
import { createFakeWorkers, type FakeHandler } from '../src/workers-fake.ts';

const enc = new TextEncoder();
const PIN = { version: '1', sha256: 'ab'.repeat(32) };
const TOOLCHAIN = {
  'patchkit.wasm': EMPTY_WASM,
  'gcc-wasm/cc1.wasm': EMPTY_WASM,
  'gcc-wasm/as.wasm': EMPTY_WASM,
  'gcc-wasm/ld.wasm': EMPTY_WASM,
  'gcc-wasm/nm.wasm': EMPTY_WASM,
  'gcc-wasm/objcopy.wasm': EMPTY_WASM,
  'gcc-wasm/inputs.bin': new Uint8Array([1, 2, 3]),
};

/** A worker that answers `init` with ready and each compile with `answer(request)`. */
function worker(answer: (r: Extract<CompileRequest, { type: 'compile' }>) => CompileReply | undefined): FakeHandler {
  return (message, w) => {
    const request = message as CompileRequest;
    if (request.type === 'init') w.reply({ type: 'ready' } satisfies CompileReply);
    else {
      const r = answer(request);
      if (r) w.reply(r);
    }
  };
}
const built = (r: { id: number; device: string }): CompileReply => ({
  type: 'built',
  id: r.id,
  dkm: enc.encode(`dkm-${r.device}`),
  log: 'ok',
});

function setup(
  handler: FakeHandler,
  files: Record<string, Uint8Array> = TOOLCHAIN,
  limits?: { startMs?: number; compileMs?: number },
) {
  const workers = createFakeWorkers({ compile: handler });
  const wasm = memoryWasmSource(files);
  return {
    workers,
    wasm,
    compiler: new WasmModuleCompiler({ pin: PIN, workers, wasm, ...(limits ? { limits } : {}) }),
  };
}

test('the toolchain id names the pinned version and hash', () => {
  assert.equal(setup(worker(built)).compiler.toolchainId, `gcc-wasm-1-${PIN.sha256}`);
});

test('the first compile starts a worker with the tools, patchkit and the inputs; later compiles reuse it', async () => {
  const { compiler, workers, wasm } = setup(worker(built));
  const a = await compiler.compile(new Uint8Array([9]), 'dev-a');
  const b = await compiler.compile(new Uint8Array([8]), 'dev-b');
  assert.equal(new TextDecoder().decode(a.dkm), 'dkm-dev-a');
  assert.equal(a.log, 'ok');
  assert.equal(new TextDecoder().decode(b.dkm), 'dkm-dev-b');
  assert.equal(workers.made.length, 1);
  const [init, ...compiles] = workers.made[0]!.posted.map((p) => p.message as CompileRequest);
  assert.equal(init!.type, 'init');
  assert.deepEqual(Object.keys((init as Extract<CompileRequest, { type: 'init' }>).tools).sort(), [
    'as',
    'cc1',
    'ld',
    'nm',
    'objcopy',
  ]);
  assert.deepEqual((init as Extract<CompileRequest, { type: 'init' }>).inputs, new Uint8Array([1, 2, 3]));
  assert.deepEqual(
    compiles.map((c) => [c.type, c.type === 'compile' ? c.device : '']),
    [
      ['compile', 'dev-a'],
      ['compile', 'dev-b'],
    ],
  );
  assert.ok(wasm.asked.includes('gcc-wasm/cc1.wasm') && wasm.asked.includes('patchkit.wasm'));
});

test('compiles run one at a time, in the order asked', async () => {
  const held: { id: number; device: string }[] = [];
  // waits on the fake worker's messages, not on the clock: until(n) resolves when the worker has received n requests
  const waiting: { n: number; done: () => void }[] = [];
  const until = (n: number) => new Promise<void>((done) => (held.length >= n ? done() : waiting.push({ n, done })));
  const { compiler, workers } = setup(
    worker((r) => {
      held.push(r);
      for (const w of waiting.filter((x) => held.length >= x.n)) w.done();
      return undefined;
    }),
  );
  const first = compiler.compile(new Uint8Array([1]), 'dev-a');
  const second = compiler.compile(new Uint8Array([2]), 'dev-b');
  await until(1);
  for (let i = 0; i < 20; i++) await Promise.resolve();
  assert.equal(held.length, 1, 'the second compile waits for the first');
  workers.made[0]!.reply(built(held[0]!));
  await first;
  await until(2);
  assert.equal(held.length, 2);
  workers.made[0]!.reply(built(held[1]!));
  assert.equal(new TextDecoder().decode((await second).dkm), 'dkm-dev-b');
});

test('a module that does not build is a CompileError; a failure of the worker is another error', async () => {
  const { compiler } = setup(
    worker((r) =>
      r.device === 'dev-a'
        ? { type: 'failed', id: r.id, error: 'cc1 failed (1): boom', compile: true }
        : { type: 'failed', id: r.id, error: 'out of memory', compile: false },
    ),
  );
  await assert.rejects(
    compiler.compile(new Uint8Array(1), 'dev-a'),
    (e) => e instanceof CompileError && e.message === 'cc1 failed (1): boom',
  );
  await assert.rejects(
    compiler.compile(new Uint8Array(1), 'dev-b'),
    (e) => !(e instanceof CompileError) && (e as Error).message === 'out of memory',
  );
});

test('a worker that crashes ends the compile in progress, and the next compile starts a new worker', async () => {
  let crash = true;
  const { compiler, workers } = setup(
    worker((r) => {
      if (crash) {
        crash = false;
        workers.made[0]!.fail('wasm trap');
        return undefined;
      }
      return built(r);
    }),
  );
  await assert.rejects(compiler.compile(new Uint8Array(1), 'dev-a'), /The module compiler stopped: wasm trap/);
  assert.equal(workers.made[0]!.terminated, true);
  assert.equal(new TextDecoder().decode((await compiler.compile(new Uint8Array(1), 'dev-a')).dkm), 'dkm-dev-a');
  assert.equal(workers.made.length, 2);
});

test('missing toolchain files and a worker that does not start fail the compile, and a later compile tries again', async () => {
  const files: Record<string, Uint8Array> = { ...TOOLCHAIN };
  delete files['gcc-wasm/cc1.wasm'];
  const missing = setup(worker(built), files);
  await assert.rejects(missing.compiler.compile(new Uint8Array(1), 'dev-a'), /no file gcc-wasm\/cc1\.wasm/);
  assert.equal(missing.workers.made.length, 0);
  files['gcc-wasm/cc1.wasm'] = EMPTY_WASM;
  // the same source object: the files appeared (a deploy finished)
  assert.equal(new TextDecoder().decode((await missing.compiler.compile(new Uint8Array(1), 'dev-a')).dkm), 'dkm-dev-a');

  let first = true;
  const broken = setup((message, w) => {
    const request = message as CompileRequest;
    if (request.type === 'init')
      w.reply(first ? { type: 'init-failed', error: 'bad patchkit.wasm' } : { type: 'ready' });
    else w.reply(built(request));
    first = false;
  });
  await assert.rejects(broken.compiler.compile(new Uint8Array(1), 'dev-a'), /did not start: bad patchkit\.wasm/);
  assert.equal(new TextDecoder().decode((await broken.compiler.compile(new Uint8Array(1), 'dev-a')).dkm), 'dkm-dev-a');
});

test('the compiler exists only where the toolchain files are', async () => {
  const workers = createFakeWorkers({ compile: worker(built) });
  assert.equal(await wasmModuleCompilerIfAvailable({ workers, wasm: memoryWasmSource({}) }), undefined);
  assert.equal(
    await wasmModuleCompilerIfAvailable({
      workers,
      wasm: memoryWasmSource({ 'gcc-wasm/toolchain.json': enc.encode('{"version":1}') }),
    }),
    undefined,
  );
  const wasm = memoryWasmSource({ 'gcc-wasm/toolchain.json': enc.encode(JSON.stringify(PIN)) });
  assert.equal((await wasmModuleCompilerIfAvailable({ workers, wasm }))?.toolchainId, `gcc-wasm-1-${PIN.sha256}`);
});

test('a worker that never answers a compile or never starts becomes an error, ends the worker, and the next compile starts a new one', async () => {
  let silent = true;
  const { compiler, workers } = setup(
    worker((r) => (silent ? undefined : built(r))),
    TOOLCHAIN,
    { compileMs: 30 },
  );
  await assert.rejects(compiler.compile(new Uint8Array(1), 'dev-a'), /did not answer within/);
  assert.equal(workers.made[0]!.terminated, true);
  silent = false;
  assert.equal(new TextDecoder().decode((await compiler.compile(new Uint8Array(1), 'dev-a')).dkm), 'dkm-dev-a');
  assert.equal(workers.made.length, 2);

  const deaf = setup(() => {}, TOOLCHAIN, { startMs: 30 });
  await assert.rejects(deaf.compiler.compile(new Uint8Array(1), 'dev-a'), /did not start within/);
  assert.equal(deaf.workers.made[0]!.terminated, true);
});
