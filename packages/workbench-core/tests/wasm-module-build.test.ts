// The module build (src/library/wasm/module-build.ts) on fake tools: which tool runs with which arguments in which order, which files it reads and writes,
// and how a failing tool or patchkit call ends. The byte-identity against the native build needs the real toolchain and is a separate check.
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { CompileError } from '../src/library/module-compiler.ts';
import type { DkmodInfo } from '../src/library/dkmod-reader.ts';
import { memoryTree, normalize, type BuildTree } from '../src/library/wasm/build-tree.ts';
import { GCC_INCLUDE, LIBGCC, ROOT, buildDkm } from '../src/library/wasm/module-build.ts';
import {
  PatchkitFailure,
  ToolFailure,
  type PatchkitTools,
  type WorkbenchFiles,
  type ToolName,
  type ToolRunner,
} from '../src/library/wasm/tools.ts';

const enc = new TextEncoder();
const dec = new TextDecoder();
const MODDIR = `${ROOT}/modules-in/demo`;

interface Call {
  tool: ToolName;
  args: string[];
}

/** Tools that write the file after `-o` (objcopy: its last argument) and answer `nm` from a table of symbols by file name. */
function fakeTools(tree: BuildTree, symbols: Record<string, string[]> = {}, fail?: (call: Call) => boolean) {
  const calls: Call[] = [];
  const runner: ToolRunner = {
    async run(tool, args) {
      const call = { tool, args };
      calls.push(call);
      if (fail?.(call)) throw new ToolFailure(tool, 1, 'demo.c:1: error: boom');
      if (tool === 'nm') {
        const file = args[args.length - 1]!;
        return (symbols[`${args.slice(0, -1).join(' ')} ${file.slice(file.lastIndexOf('/') + 1)}`] ?? [])
          .map((n) => `00000000 T ${n}`)
          .join('\n');
      }
      const out = tool === 'objcopy' ? args[args.length - 1]! : args[args.indexOf('-o') + 1]!;
      tree.put(out, enc.encode(`${tool}:${args.join(' ')}`));
      return '';
    },
  };
  return { runner, calls };
}

interface PatchkitLog {
  moduleIds: [string, string][];
  sharc: { sources: string[]; includes: Record<string, string> }[];
  cf: string[];
  pack: { manifest: string; files: Record<string, string>; id: string; device: string; workbench?: unknown }[];
}

function fakePatchkit(
  files: Record<string, string>,
  moduleToml: string,
  ids = '',
  workbench: WorkbenchFiles | null = null,
): { tools: PatchkitTools; log: PatchkitLog } {
  const log: PatchkitLog = { moduleIds: [], sharc: [], cf: [], pack: [] };
  const info: DkmodInfo = {
    id: 'em/demo',
    version: '1.0.0',
    author: 'em',
    type: 'machine',
    page_sha256: null,
    files: [],
    manifest: null,
    module_toml: moduleToml,
  };
  const tools: PatchkitTools = {
    dkmodInfo: () => info,
    dkmodFiles: () => new Map(Object.entries(files).map(([p, t]) => [p, enc.encode(t)])),
    moduleIds(manifest, id) {
      log.moduleIds.push([manifest, id]);
      return ids;
    },
    workbench: () => workbench,
    sharcObject(input) {
      log.sharc.push(input);
      return `sharc-object(${input.sources.join('+')})`;
    },
    cfObject(elf) {
      log.cf.push(dec.decode(elf));
      return `cf-object(${log.cf.length})`;
    },
    pack(bundle, id, device) {
      const m = bundle.modules[0]!;
      log.pack.push({
        manifest: m.manifest,
        files: m.files,
        id,
        device,
        ...(m.workbench ? { workbench: m.workbench } : {}),
      });
      return { dkm: enc.encode(`dkm:${id}:${device}`), addrmap: `map:${id}:${device}` };
    },
  };
  return { tools, log };
}

/** The inputs of a build: SDK sources, gcc's headers and libgcc. */
function inputs(tree: BuildTree, sdkFiles = ['a', 'b']) {
  for (const n of sdkFiles) tree.put(`${ROOT}/sdk/src/${n}.c`, enc.encode(`/* ${n} */`));
  tree.put(`${GCC_INCLUDE}/stddef.h`, enc.encode('/* */'));
  tree.put(LIBGCC, enc.encode('ar'));
}

const C_MODULE = `[module]\nid = "em/demo"\n[[object]]\npath = "build/demo.dko.json"\nsources = ["src/module.c"]\n`;

test('a C module compiles, links the SDK members it calls and the libgcc helpers it needs, then packs', async () => {
  const tree = memoryTree();
  inputs(tree);
  const { runner, calls } = fakeTools(tree, {
    '-g --defined-only sdk.o': ['dk_log', 'dk_other'],
    '-u 0_module.o': ['dk_log', 'dk_missing', '__udivdi3'],
    '-u sdk-linked.o': ['__udivdi3'],
    [`-g --defined-only ${LIBGCC.slice(1)}`]: ['__udivdi3', 'not_helper'],
    '-g --defined-only sdk-linked.o': ['dk_log', 'main'],
    '-g --defined-only helpers.o': ['dk_log', 'main', '__udivdi3', '__umoddi3'],
  });
  const { tools, log } = fakePatchkit({ 'module.toml': C_MODULE, 'src/module.c': 'int x;' }, C_MODULE);
  const r = await buildDkm({ dkmod: new Uint8Array(1), device: 'dev-a', tools: runner, patchkit: tools, tree });

  const steps = calls.map(
    (c) =>
      c.tool +
      ' ' +
      c.args.filter((a) => !a.startsWith('-I') && !a.startsWith('-f') && !a.startsWith('-W') && a !== '-Os').join(' '),
  );
  assert.deepEqual(steps, [
    `cc1 -quiet -dumpbase module.c -dumpbase-ext .c -mcpu=54418 -std=c11 -isystem ${GCC_INCLUDE} ${MODDIR}/src/module.c -o ${ROOT}/tmp/0_module.s`,
    `as -mcpu=54418 -o ${ROOT}/tmp/0_module.o ${ROOT}/tmp/0_module.s`,
    `cc1 -quiet -dumpbase a.c -dumpbase-ext .c -mcpu=54418 -std=c11 -isystem ${GCC_INCLUDE} ${ROOT}/sdk/src/a.c -o ${ROOT}/tmp/sdk0.s`,
    `as -mcpu=54418 -o ${ROOT}/tmp/sdk0.o ${ROOT}/tmp/sdk0.s`,
    `cc1 -quiet -dumpbase b.c -dumpbase-ext .c -mcpu=54418 -std=c11 -isystem ${GCC_INCLUDE} ${ROOT}/sdk/src/b.c -o ${ROOT}/tmp/sdk1.s`,
    `as -mcpu=54418 -o ${ROOT}/tmp/sdk1.o ${ROOT}/tmp/sdk1.s`,
    `ld -r -o ${ROOT}/tmp/sdk.o ${ROOT}/tmp/sdk0.o ${ROOT}/tmp/sdk1.o`,
    `nm -g --defined-only ${ROOT}/tmp/sdk.o`,
    `nm -u ${ROOT}/tmp/0_module.o`,
    `ld -r --gc-sections -o ${ROOT}/tmp/sdk-part.o -u dk_log ${ROOT}/tmp/sdk.o`,
    `ld -r -o ${ROOT}/tmp/sdk-linked.o ${ROOT}/tmp/0_module.o ${ROOT}/tmp/sdk-part.o`,
    `nm -u ${ROOT}/tmp/sdk-linked.o`,
    `nm -g --defined-only ${LIBGCC}`,
    `nm -g --defined-only ${ROOT}/tmp/sdk-linked.o`,
    `ld -r -o ${ROOT}/tmp/helpers.o ${ROOT}/tmp/sdk-linked.o ${LIBGCC}`,
    `nm -g --defined-only ${ROOT}/tmp/helpers.o`,
    `objcopy --remove-section=.eh_frame --localize-symbol=__udivdi3 --localize-symbol=__umoddi3 ${ROOT}/tmp/helpers.o ${ROOT}/tmp/helpers-local.o`,
  ]);
  // the include folders: the module's own first, then the repository's, in the order of pins.toml
  const first = calls[0]!.args.filter((a) => a.startsWith('-I'));
  assert.deepEqual(first, [
    `-I${MODDIR}/build/gen`,
    `-I${MODDIR}/src`,
    ...[
      'ports/bindings/inc',
      'ports/bindings/include',
      'runtime/core/include',
      'runtime/platform/ui/include',
      'sdk/include',
    ].map((d) => `-I${ROOT}/${d}`),
  ]);
  assert.deepEqual(
    first.slice(2),
    calls[2]!.args.filter((a) => a.startsWith('-I')),
  );
  // patchkit gets the last file of the link, the manifest with the object it made, the id and the device
  assert.equal(log.cf.length, 1);
  assert.match(log.cf[0]!, /^objcopy:/);
  assert.deepEqual(log.pack, [
    { manifest: C_MODULE, files: { 'build/demo.dko.json': 'cf-object(1)' }, id: 'em/demo', device: 'dev-a' },
  ]);
  assert.equal(dec.decode(r.dkm), 'dkm:em/demo:dev-a');
});

test('a module that calls no SDK function and needs no helper goes from its object straight to patchkit', async () => {
  const tree = memoryTree();
  inputs(tree);
  const { runner, calls } = fakeTools(tree, { '-g --defined-only sdk.o': ['dk_log'] });
  const { tools, log } = fakePatchkit({ 'module.toml': C_MODULE, 'src/module.c': 'int x;' }, C_MODULE);
  await buildDkm({ dkmod: new Uint8Array(1), device: 'dev-b', tools: runner, patchkit: tools, tree });
  assert.equal(calls.filter((c) => c.tool === 'objcopy').length, 0);
  assert.equal(calls.filter((c) => c.tool === 'ld' && c.args.includes('--gc-sections')).length, 0);
  // patchkit gets the object of `as`: nothing was linked after it
  assert.equal(log.cf[0], `as:-mcpu=54418 -o ${ROOT}/tmp/0_module.o ${ROOT}/tmp/0_module.s`);
  assert.equal(log.pack[0]!.device, 'dev-b');
});

test('several sources are merged with ld -r; the package files and module_ids.h are in the tree for the compiler', async () => {
  const toml = `[[object]]\npath = "build/demo.dko.json"\nsources = ["src/a.c", "src/b.c"]\n`;
  const tree = memoryTree();
  inputs(tree, []);
  const { runner, calls } = fakeTools(tree);
  const { tools, log } = fakePatchkit({ 'module.toml': toml, 'src/a.c': 'a', 'src/b.c': 'b' }, toml, '#define ID 1\n');
  await buildDkm({ dkmod: new Uint8Array(1), device: 'dev-a', tools: runner, patchkit: tools, tree });
  assert.deepEqual(log.moduleIds, [[toml, 'em/demo']]);
  assert.equal(dec.decode(tree.get(`${MODDIR}/build/gen/module_ids.h`)), '#define ID 1\n');
  assert.equal(dec.decode(tree.get(`${MODDIR}/src/b.c`)), 'b');
  const merge = calls.find((c) => c.tool === 'ld')!;
  assert.deepEqual(merge.args, ['-r', '-o', `${ROOT}/tmp/all.o`, `${ROOT}/tmp/0_a.o`, `${ROOT}/tmp/1_b.o`]);
});

const WORKBENCH: WorkbenchFiles = {
  files: {
    'workbench_descriptor.h': '/* descriptor */',
    'workbench_queries.h': '/* queries */',
    'workbench_queries.c': 'int q;',
  },
  runtime_floor: 7,
  descriptor: [1, 2],
  query_source: 'workbench_queries.c',
};

test('the generated Workbench files are in build/gen before the C is compiled, the query source is compiled with the first C object, and the pack gets the floor and descriptor', async () => {
  const toml = `[[object]]\npath = "build/dsp.dko.json"\nsources = ["dsp/main.s"]\n[[object]]\npath = "build/demo.dko.json"\nsources = ["src/module.c"]\n[[object]]\npath = "build/other.dko.json"\nsources = ["src/other.c"]\n`;
  const tree = memoryTree();
  inputs(tree, []);
  const { runner, calls } = fakeTools(tree);
  const { tools, log } = fakePatchkit(
    { 'module.toml': toml, 'dsp/main.s': 'main', 'src/module.c': 'int x;', 'src/other.c': 'int y;' },
    toml,
    '',
    WORKBENCH,
  );
  await buildDkm({ dkmod: new Uint8Array(1), device: 'dev-a', tools: runner, patchkit: tools, tree });
  for (const [name, text] of Object.entries(WORKBENCH.files))
    assert.equal(dec.decode(tree.get(`${MODDIR}/build/gen/${name}`)), text, name);
  const compiled = calls.filter((c) => c.tool === 'cc1').map((c) => c.args[c.args.indexOf('-o') - 1]);
  assert.deepEqual(compiled, [
    `${MODDIR}/src/module.c`,
    `${MODDIR}/build/gen/workbench_queries.c`,
    `${MODDIR}/src/other.c`,
  ]);
  assert.deepEqual(log.pack[0]!.workbench, { runtime_floor: 7, descriptor: [1, 2] });
});

test('a module with no Workbench declaration compiles no query source and gives the pack no part', async () => {
  const tree = memoryTree();
  inputs(tree, []);
  const { runner, calls } = fakeTools(tree);
  const { tools, log } = fakePatchkit({ 'module.toml': C_MODULE, 'src/module.c': 'int x;' }, C_MODULE);
  await buildDkm({ dkmod: new Uint8Array(1), device: 'dev-a', tools: runner, patchkit: tools, tree });
  assert.equal(calls.filter((c) => c.tool === 'cc1').length, 1);
  assert.equal('workbench' in log.pack[0]!, false);
});

test('a SHARC+ object goes to patchkit as texts, with the include files of the module, its own folder and the SDK, the first folder winning', async () => {
  const toml = `[[object]]\npath = "build/dsp.dko.json"\nsources = ["dsp/main.s"]\n[[object]]\npath = "build/payload.hex"\nsources = []\n`;
  const tree = memoryTree();
  inputs(tree, []);
  tree.put(`${ROOT}/sdk/dsp/contract/shared.inc`, enc.encode('sdk shared'));
  tree.put(`${ROOT}/sdk/dsp/contract/only-sdk.inc`, enc.encode('sdk only'));
  const { runner, calls } = fakeTools(tree);
  const { tools, log } = fakePatchkit(
    {
      'module.toml': toml,
      'dsp/main.s': 'main',
      'dsp/local.inc': 'local',
      'src/shared.inc': 'module shared',
      'build/payload.hex': 'DEADBEEF',
    },
    toml,
  );
  await buildDkm({ dkmod: new Uint8Array(1), device: 'dev-a', tools: runner, patchkit: tools, tree });
  assert.equal(calls.length, 0, 'no ColdFire tool runs for a SHARC+ source');
  assert.deepEqual(log.sharc[0]!.sources, ['main']);
  assert.equal(log.sharc[0]!.includes['shared.inc'], 'module shared');
  assert.equal(log.sharc[0]!.includes['only-sdk.inc'], 'sdk only');
  assert.equal(log.sharc[0]!.includes['local.inc'], 'local');
  assert.deepEqual(log.pack[0]!.files, { 'build/dsp.dko.json': 'sharc-object(main)', 'build/payload.hex': 'DEADBEEF' });
});

test('a failing tool or patchkit call is a CompileError with the tool text; another error is not turned into one', async () => {
  const tree = memoryTree();
  inputs(tree);
  const files = { 'module.toml': C_MODULE, 'src/module.c': 'int x;' };
  const { runner } = fakeTools(tree, {}, (c) => c.tool === 'cc1');
  await assert.rejects(
    buildDkm({
      dkmod: new Uint8Array(1),
      device: 'dev-a',
      tools: runner,
      patchkit: fakePatchkit(files, C_MODULE).tools,
      tree,
    }),
    (e: unknown) => e instanceof CompileError && /cc1 failed \(1\):\ndemo\.c:1: error: boom/.test(e.message),
  );

  const bad = fakePatchkit(files, C_MODULE).tools;
  bad.pack = () => {
    throw new PatchkitFailure('pk_pack', 'no machine page');
  };
  await assert.rejects(
    buildDkm({ dkmod: new Uint8Array(1), device: 'dev-a', tools: fakeTools(tree).runner, patchkit: bad, tree }),
    (e: unknown) => e instanceof CompileError && e.message === 'pk_pack: no machine page',
  );

  const broken = fakePatchkit(files, C_MODULE).tools;
  broken.dkmodFiles = () => {
    throw new Error('out of memory');
  };
  await assert.rejects(
    buildDkm({ dkmod: new Uint8Array(1), device: 'dev-a', tools: fakeTools(tree).runner, patchkit: broken, tree }),
    (e: unknown) => e instanceof Error && !(e instanceof CompileError) && e.message === 'out of memory',
  );
});

test('a payload object that the package does not carry is a compile error', async () => {
  const toml = `[[object]]\npath = "build/payload.hex"\nsources = []\n`;
  const tree = memoryTree();
  inputs(tree, []);
  await assert.rejects(
    buildDkm({
      dkmod: new Uint8Array(1),
      device: 'dev-a',
      tools: fakeTools(tree).runner,
      patchkit: fakePatchkit({ 'module.toml': toml }, toml).tools,
      tree,
    }),
    /build\/payload\.hex is listed in module\.toml/,
  );
});

test('paths are normalized', () => {
  assert.equal(normalize('/a/./b/../c//d'), '/a/c/d');
});
