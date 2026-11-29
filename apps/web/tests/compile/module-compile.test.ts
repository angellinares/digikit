// The module compiler on the real WebAssembly toolchain (`patchkit:gcc-wasm`) gives the bytes of the native `patchkit pack`: the `.dkmod` of a C
// fixture module (the `dkmod-export` target of the fixture) is compiled by `WasmModuleCompiler` in the real compile worker (in this process) and its
// `.dkm` for each runtime device is compared with the native pack output (`<fixture>:pack`). Both are
// built by the dependencies of the Nx target `@digi/web:test-compile`; nothing is built here besides what the compiler under test does.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, expect, test } from 'vitest';
import { parse } from 'smol-toml';
import { patchkitTools } from '@digi/workbench-core/library/wasm/patchkit-tools.ts';
import { wasmModuleCompilerIfAvailable } from '@digi/workbench-core/library/wasm/wasm-compiler.ts';
import { headerInfo } from '@digi/workbench-core/modules/dktransfer.ts';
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

/** One compiler for every test of the file: the compile worker's module is loaded once in this process, so it serves one fake worker. */
let shared: Promise<Awaited<ReturnType<typeof wasmModuleCompilerIfAvailable>>> | undefined;
const sharedCompiler = () =>
  (shared ??= compileWorker().then((workers) => wasmModuleCompilerIfAvailable({ workers, wasm })));
afterAll(async () => void (await (await shared)?.close()));

/** The fixtures: the exported `.dkmod` (`dkmod-export`) and the native pack output (`pack`) of each. */
const fixtures = [
  {
    name: 'c-demo',
    dkmod: 'dist/dkmod/test-c-demo-0.1.0.dkmod',
    native: (d: string) => `dist/modules/${d}/c-demo.dkm`,
  },
  {
    name: 'settings-a',
    dkmod: 'dist/dkmod/test-settings-a-0.1.0.dkmod',
    native: (d: string) => `dist/modules/${d}/settings-a.dkm`,
  },
];

/** The devices the fixture targets (`[targets]` keys are `<device>-<firmware>`). */
function devicesOf(name: string): string[] {
  const manifest = parse(readFileSync(join(root, `tests/fixtures/modules/${name}/module.toml`), 'utf8')) as {
    targets: Record<string, string>;
  };
  return [...new Set(Object.keys(manifest.targets).map((t) => t.split('-')[0]!))];
}

// c-demo needs the ColdFire libgcc helpers; settings-a has a `workbench.toml` (the settings header) and a `workbench/*.proto` (the query codec), whose
// generated headers and query source the compile makes with patchkit.wasm before cc1
for (const fixture of fixtures)
  test(`${fixture.name} compiled from its .dkmod in WebAssembly equals the native pack, for every runtime device`, async () => {
    const compiler = await sharedCompiler();
    assert.ok(compiler, 'dist/gcc-wasm has no toolchain.json: run patchkit:gcc-wasm');
    const dkmod = read(fixture.dkmod);
    const devices = devicesOf(fixture.name);
    expect(devices.length).toBeGreaterThan(1);
    for (const device of devices) {
      const { dkm } = await compiler.compile(dkmod, device);
      const native = read(fixture.native(device));
      assert.equal(Buffer.from(dkm).toString('hex'), Buffer.from(native).toString('hex'), `${device}: .dkm differs`);
    }
  });

test('a module of another id made from the files of settings-a compiles in WebAssembly, with its own name and the same size as the native pack', async () => {
  const compiler = await sharedCompiler();
  assert.ok(compiler, 'dist/gcc-wasm has no toolchain.json: run patchkit:gcc-wasm');
  // the package is made by patchkit's own pack (pk_dkmod_pack) from the fixture's files: only the id differs
  const patchkit = patchkitTools(
    await WebAssembly.instantiate(await WebAssembly.compile(new Uint8Array(read('apps/web/public/patchkit.wasm'))), {}),
  );
  const files = patchkit.dkmodFiles(read('dist/dkmod/test-settings-a-0.1.0.dkmod'));
  const toml = new TextDecoder().decode(files.get('module.toml')).replace('test/settings-a', 'you/pagedemo');
  assert.match(toml, /id = "you\/pagedemo"/);
  files.set('module.toml', new TextEncoder().encode(toml));
  const pagedemo = patchkit.dkmodPack(files);
  for (const device of devicesOf('settings-a')) {
    const { dkm } = await compiler.compile(pagedemo, device);
    const native = read(`dist/modules/${device}/settings-a.dkm`);
    assert.equal(headerInfo(dkm)?.name, 'you/pagedemo', `${device}: the header names the module`);
    assert.equal(dkm.length, native.length, `${device}: same size as the native pack of settings-a`);
    // only the bytes that depend on the id differ (the name, the keys hashed from it, the file hash), a small part of the file
    let differing = 0;
    for (let i = 0; i < dkm.length; i++) if (dkm[i] !== native[i]) differing++;
    expect(differing).toBeGreaterThan(0);
    expect(differing).toBeLessThan(dkm.length / 4);
  }
});
