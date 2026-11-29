// The module build in the browser and the desktop app: the files of a `.dkmod` to the `.dkm` of one device, with gcc's `cc1`, `as`, `ld`, `nm`
// and `objcopy` as WebAssembly and patchkit.wasm for what patchkit does itself. The steps and flags are those of `patchkit build` and `pack`
// (packages/patchkit/src/build/cf.rs; finding 160 has the table). The output is byte-identical to the native build.
//
// `inputs` is the repository's side of the build: the include folders and `sdk/src` below `ROOT`, gcc's headers in `/gcc-include` and the ColdFire libgcc.
import { parse } from 'smol-toml';
import { CompileError } from '../module-compiler.ts';
import { normalize, type BuildTree } from './build-tree.ts';
import { PatchkitFailure, ToolFailure, type PatchkitTools, type ToolName, type ToolRunner } from './tools.ts';

/** Where the repository's files sit in the tree: gcc embeds source paths in its output, so the same root gives the same bytes. */
export const ROOT = '/digikit';
export const GCC_INCLUDE = '/gcc-include';
export const LIBGCC = '/libgcc-cf54418.a';

const MODULES_IN = `${ROOT}/modules-in`;
const CFLAGS = [
  '-mcpu=54418',
  '-std=c11',
  '-Os',
  '-ffreestanding',
  '-fno-builtin',
  '-fno-pic',
  '-fno-pie',
  '-ffunction-sections',
  '-fdata-sections',
  '-fno-asynchronous-unwind-tables',
  '-fno-unwind-tables',
  '-fno-stack-protector',
  '-Wall',
  '-Wextra',
  '-Werror',
];
// tools/patchkit/toolchain/pins.toml [include] cf: the repository include folders that follow the module's own `build/gen` and `src`
const GLOBAL_INC = [
  'ports/bindings/inc',
  'ports/bindings/include',
  'runtime/core/include',
  'runtime/platform/ui/include',
  'sdk/include',
];
const dec = new TextDecoder();
const enc = new TextEncoder();

interface ObjectEntry {
  path: string;
  sources: string[];
}

function objectsOf(manifest: string): ObjectEntry[] {
  const objects = (parse(manifest) as { object?: { path?: unknown; sources?: unknown }[] }).object ?? [];
  return objects.map((o) => ({
    path: String(o.path),
    sources: Array.isArray(o.sources) ? o.sources.map(String) : [],
  }));
}

const isAsm = (s: string) => s.endsWith('.s') || s.endsWith('.S');
/** An object of SHARC+ sources: assembly under a `dsp` folder. */
const isSharc = (o: ObjectEntry) =>
  o.sources.every((s) => s.endsWith('.s')) && o.sources.some((s) => s.split('/').includes('dsp'));
const lastName = (path: string) => path.slice(path.lastIndexOf('/') + 1);

class Build {
  readonly log: string[] = [];
  constructor(
    private readonly tools: ToolRunner,
    private readonly tree: BuildTree,
  ) {}

  private run(tool: ToolName, args: string[]): Promise<string> {
    this.log.push([tool, args.find((a) => /\.(c|s|o)$/.test(a)) ?? ''].join(' ').trim());
    return this.tools.run(tool, args);
  }

  /** One C or assembly source to a relocatable object. */
  private async compile(src: string, obj: string, includeDirs: string[]): Promise<void> {
    if (isAsm(src)) {
      await this.run('as', ['-mcpu=54418', '-o', obj, src]);
      return;
    }
    const asm = obj.replace(/\.o$/, '.s');
    await this.run('cc1', [
      '-quiet',
      '-dumpbase',
      lastName(src),
      '-dumpbase-ext',
      '.c',
      ...CFLAGS,
      ...includeDirs.map((d) => `-I${d}`),
      '-isystem',
      GCC_INCLUDE,
      src,
      '-o',
      asm,
    ]);
    await this.run('as', ['-mcpu=54418', '-o', obj, asm]);
  }

  private async symbols(obj: string, flags: string[]): Promise<string[]> {
    return (await this.run('nm', [...flags, obj]))
      .split('\n')
      .map((l) => l.trim().split(/\s+/).pop() ?? '')
      .filter(Boolean);
  }

  /** `patchkit build`'s proto_of_sources for ColdFire C: compile, merge, link the SDK members the sources call, resolve the libgcc helpers. */
  async protoElf(sources: string[], includeDirs: string[], sdkSources: string[]): Promise<Uint8Array> {
    const tmp = `${ROOT}/tmp`;
    this.tree.mkdir(tmp);
    const objs: string[] = [];
    for (const [i, s] of sources.entries()) {
      const obj = `${tmp}/${i}_${lastName(s).replace(/\.[^.]+$/, '')}.o`;
      await this.compile(s, obj, includeDirs);
      objs.push(obj);
    }
    let merged = objs[0]!;
    if (objs.length > 1) {
      merged = `${tmp}/all.o`;
      await this.run('ld', ['-r', '-o', merged, ...objs]);
    }
    if (sdkSources.length && sources.some((s) => s.endsWith('.c'))) {
      const sdkObjs: string[] = [];
      for (const [i, s] of sdkSources.entries()) {
        const obj = `${tmp}/sdk${i}.o`;
        await this.compile(
          s,
          obj,
          GLOBAL_INC.map((d) => `${ROOT}/${d}`),
        );
        sdkObjs.push(obj);
      }
      await this.run('ld', ['-r', '-o', `${tmp}/sdk.o`, ...sdkObjs]);
      const globals = new Set(await this.symbols(`${tmp}/sdk.o`, ['-g', '--defined-only']));
      const roots = [...new Set((await this.symbols(merged, ['-u'])).filter((n) => globals.has(n)))].sort();
      if (roots.length) {
        await this.run('ld', [
          '-r',
          '--gc-sections',
          '-o',
          `${tmp}/sdk-part.o`,
          ...roots.flatMap((r) => ['-u', r]),
          `${tmp}/sdk.o`,
        ]);
        await this.run('ld', ['-r', '-o', `${tmp}/sdk-linked.o`, merged, `${tmp}/sdk-part.o`]);
        merged = `${tmp}/sdk-linked.o`;
      }
    }
    // the compiler helpers (__udivdi3, ...) from the ColdFire libgcc, made local
    const undefinedNames = await this.symbols(merged, ['-u']);
    if (undefinedNames.length) {
      const helpers = new Set((await this.symbols(LIBGCC, ['-g', '--defined-only'])).filter((n) => n.startsWith('__')));
      if (undefinedNames.some((n) => helpers.has(n))) {
        const before = new Set(await this.symbols(merged, ['-g', '--defined-only']));
        await this.run('ld', ['-r', '-o', `${tmp}/helpers.o`, merged, LIBGCC]);
        const after = await this.symbols(`${tmp}/helpers.o`, ['-g', '--defined-only']);
        const added = [...new Set(after)].filter((n) => !before.has(n)).sort();
        // not in place: objcopy's temporary file needs mkstemp, which WASI lacks
        await this.run('objcopy', [
          '--remove-section=.eh_frame',
          ...added.map((n) => `--localize-symbol=${n}`),
          `${tmp}/helpers.o`,
          `${tmp}/helpers-local.o`,
        ]);
        merged = `${tmp}/helpers-local.o`;
      }
    }
    return this.tree.get(merged);
  }
}

function textFiles(tree: BuildTree, dir: string, pattern: RegExp): string[] {
  return tree.list(dir).filter((p) => pattern.test(p));
}

/** The SHARC+ include files by name, in the order of the native include path (a name found first wins). */
function sharcIncludes(tree: BuildTree, moddir: string, sources: string[]): Record<string, string> {
  const includes: Record<string, string> = {};
  const dirs = [`${moddir}/build/gen`, `${moddir}/src`, `${ROOT}/sdk/dsp/contract`, `${ROOT}/sdk`];
  for (const s of sources) dirs.push(normalize(`${moddir}/${s}`).replace(/\/[^/]*$/, ''));
  for (const d of dirs)
    for (const f of textFiles(tree, d, /\.(inc|s|h)$/)) includes[f.slice(d.length + 1)] ??= dec.decode(tree.get(f));
  return includes;
}

export interface BuildInput {
  dkmod: Uint8Array;
  device: string;
  tools: ToolRunner;
  patchkit: PatchkitTools;
  /** Holds the inputs (see the top of this file); the module's files are added to it. */
  tree: BuildTree;
}

/** The `.dkm` of the package for the device, and the steps that ran. Throws `CompileError` for a module that does not build. */
export async function buildDkm({
  dkmod,
  device,
  tools,
  patchkit,
  tree,
}: BuildInput): Promise<{ dkm: Uint8Array; addrmap: string; log: string }> {
  const build = new Build(tools, tree);
  try {
    const info = patchkit.dkmodInfo(dkmod);
    const files = patchkit.dkmodFiles(dkmod);
    const id = info.id;
    const moddir = `${MODULES_IN}/${id.split('/').pop()}`;
    for (const [path, bytes] of files) tree.put(`${moddir}/${path}`, bytes);
    const manifest = info.module_toml;
    const ids = patchkit.moduleIds(manifest, id); // build/gen/module_ids.h, which `patchkit gen` writes before a native build
    if (ids) tree.put(`${moddir}/build/gen/module_ids.h`, enc.encode(ids));
    // the generated Workbench headers (settings descriptor, query codec) are inputs of the C like module_ids.h; a package holds no `build/`
    const workbench = patchkit.workbench(dkmod);
    for (const [name, text] of Object.entries(workbench?.files ?? {}))
      tree.put(`${moddir}/build/gen/${name}`, enc.encode(text));
    // the generated query source is compiled with the first ColdFire object that has a C source (two would define it twice)
    let queryTaken: boolean = false;
    const sdkSources = textFiles(tree, `${ROOT}/sdk/src`, /\.c$/).sort();
    const dkos: Record<string, string> = {};
    for (const o of objectsOf(manifest)) {
      if (o.sources.length === 0) {
        const payload = files.get(o.path); // a payload file of the package (hex text), carried as it is
        if (!payload) throw new CompileError(`${o.path} is listed in module.toml but is not in the package`);
        dkos[o.path] = dec.decode(payload);
      } else if (isSharc(o)) {
        dkos[o.path] = patchkit.sharcObject({
          sources: o.sources.map((s) => dec.decode(tree.get(`${moddir}/${s}`))),
          includes: sharcIncludes(tree, moddir, o.sources),
          defines: [],
        });
        build.log.push(`patchkit sharc ${o.path}`);
      } else {
        const takesQueries: boolean =
          !queryTaken && workbench?.query_source != null && o.sources.some((s) => s.endsWith('.c'));
        queryTaken ||= takesQueries;
        const elf = await build.protoElf(
          [
            ...o.sources.map((s) => `${moddir}/${s}`),
            ...(takesQueries ? [`${moddir}/build/gen/${workbench!.query_source}`] : []),
          ],
          [`${moddir}/build/gen`, `${moddir}/src`, ...GLOBAL_INC.map((d) => `${ROOT}/${d}`)],
          sdkSources,
        );
        dkos[o.path] = patchkit.cfObject(elf, { source_sha256: '0'.repeat(64), toolchain: {} });
        build.log.push(`patchkit object ${o.path}`);
      }
    }
    const { dkm, addrmap } = patchkit.pack(
      {
        ports: [],
        modules: [
          {
            manifest,
            files: dkos,
            ...(workbench
              ? { workbench: { runtime_floor: workbench.runtime_floor, descriptor: workbench.descriptor } }
              : {}),
          },
        ],
      },
      id,
      device,
    );
    return { dkm, addrmap, log: build.log.join('\n') };
  } catch (e) {
    if (e instanceof ToolFailure || e instanceof PatchkitFailure) throw new CompileError(e.message);
    throw e;
  }
}
