// The module compiler on the real WebAssembly toolchain (`patchkit:gcc-wasm`) gives the bytes of the native `patchkit pack`: the `.dkmod` of a C
// fixture module (the `dkmod-export` target of test/c-demo, which needs the ColdFire libgcc helpers) is compiled by `WasmModuleCompiler` in the real
// compile worker (in this process) and its `.dkm` for each runtime device is compared with the native pack output (`test/c-demo:pack`). Both are
// built by the dependencies of the Nx target `@digi/web:test-compile`; nothing is built here besides what the compiler under test does.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { parse } from 'smol-toml';
import { wasmModuleCompilerIfAvailable } from '@digi/workbench-core/library/wasm/wasm-compiler.ts';
import { createFakeWorkers, type FakeWorker } from '@digi/workbench-core/workers-fake.ts';
import type { WasmSource } from '@digi/workbench-core/wasm-source.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');

const read = (rel: string): Uint8Array => new Uint8Array(readFileSync(join(root, rel)));
const exact = (b: Uint8Array): ArrayBuffer => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;

/** The files the way the apps name them: the site's `gcc-wasm/` folder from `dist/`, patchkit.wasm from the site's public folder. */
const wasm: WasmSource = {
  async bytes(name) {
    if (name === 'patchkit.wasm') return exact(read('apps/web/public/patchkit.wasm'));
    if (name === 'gcc-wasm/inputs.bin') return exact(read('dist/gcc-wasm-inputs/inputs.bin'));
    if (name.startsWith('gcc-wasm/')) return exact(read(`dist/${name}`));
    throw new Error(`no file ${name}`);
  },
};

/** The compile worker's own code, run in this process: its global `self` and `postMessage` are the fake worker's. */
async function compileWorker(): Promise<ReturnType<typeof createFakeWorkers>> {
  let page: FakeWorker | undefined;
  const g = globalThis as unknown as {
    self: { onmessage?: (e: { data: unknown }) => void };
    postMessage: (message: unknown) => void;
  };
  g.self = {};
  g.postMessage = (message) => page?.reply(message);
  await import('@digi/workbench-core/compile-worker.ts');
  return createFakeWorkers({
    compile: (message, worker) => {
      page = worker;
      g.self.onmessage?.({ data: message });
    },
  });
}

test('a C module compiled from its .dkmod in WebAssembly equals the native pack, for every runtime device', async () => {
  const compiler = await wasmModuleCompilerIfAvailable({ workers: await compileWorker(), wasm });
  assert.ok(compiler, 'dist/gcc-wasm has no toolchain.json: run patchkit:gcc-wasm');
  const dkmod = read('dist/dkmod/test-c-demo-0.1.0.dkmod');
  // the devices the fixture targets (`[targets]` keys are `<device>-<firmware>`)
  const manifest = parse(readFileSync(join(root, 'tests/fixtures/modules/c-demo/module.toml'), 'utf8')) as {
    targets: Record<string, string>;
  };
  const devices = [...new Set(Object.keys(manifest.targets).map((t) => t.split('-')[0]!))];
  expect(devices.length).toBeGreaterThan(1);
  assert.ok(devices.length >= 2, `the fixture targets ${devices}`);
  for (const device of devices) {
    const { dkm } = await compiler.compile(dkmod, device);
    const native = read(`dist/modules/${device}/c-demo.dkm`);
    assert.equal(Buffer.from(dkm).toString('hex'), Buffer.from(native).toString('hex'), `${device}: .dkm differs`);
  }
  await compiler.close();
});
