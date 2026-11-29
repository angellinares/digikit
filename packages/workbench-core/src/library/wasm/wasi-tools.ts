// `ToolRunner` on the WASI shim (@bjorn3/browser_wasi_shim): every run is a fresh instance of the tool's compiled module whose file system is the build
// tree, mounted as the one preopen `/`. This is the only file that touches the shim.
import { ConsoleStdout, Directory, File, OpenFile, PreopenDirectory, WASI } from '@bjorn3/browser_wasi_shim';
import { pathParts, type BuildTree } from './build-tree.ts';
import { ToolFailure, type ToolName, type ToolRunner } from './tools.ts';

/** The build tree over a shim directory (the tools read and write it while they run). */
export function wasiTree(): BuildTree & { readonly root: Directory } {
  const root = new Directory(new Map());
  const dir = (path: string, make: boolean): Directory | undefined => {
    let d = root;
    for (const p of pathParts(path)) {
      let n = d.contents.get(p);
      if (!n) {
        if (!make) return undefined;
        n = new Directory(new Map());
        d.contents.set(p, n);
      }
      if (!(n instanceof Directory)) return undefined;
      d = n;
    }
    return d;
  };
  const walk = (d: Directory, prefix: string, out: string[]) => {
    for (const [name, node] of d.contents) {
      if (node instanceof Directory) walk(node, `${prefix}/${name}`, out);
      else out.push(`${prefix}/${name}`);
    }
  };
  return {
    root,
    put(path, bytes) {
      const parts = pathParts(path);
      const name = parts.pop()!;
      dir(parts.join('/'), true)!.contents.set(name, new File(bytes));
    },
    get(path) {
      const parts = pathParts(path);
      const name = parts.pop()!;
      const f = dir(parts.join('/'), false)?.contents.get(name);
      if (!(f instanceof File)) throw new Error(`no file /${[...parts, name].join('/')}`);
      return f.data;
    },
    mkdir: (path) => void dir(path, true),
    list(path) {
      const d = dir(path, false);
      const out: string[] = [];
      if (d) walk(d, '/' + pathParts(path).join('/'), out);
      return out.sort();
    },
  };
}

export function wasiToolRunner(
  tools: Record<ToolName, WebAssembly.Module>,
  tree: ReturnType<typeof wasiTree>,
): ToolRunner {
  return {
    async run(tool, args) {
      const out: string[] = [];
      const err: string[] = [];
      const fds = [
        new OpenFile(new File(new Uint8Array(0))),
        ConsoleStdout.lineBuffered((l) => out.push(l)),
        ConsoleStdout.lineBuffered((l) => err.push(l)),
        new PreopenDirectory('/', tree.root.contents),
      ];
      const wasi = new WASI(['tool', ...args], [], fds, { debug: false });
      const instance = await WebAssembly.instantiate(tools[tool], { wasi_snapshot_preview1: wasi.wasiImport });
      const code = wasi.start(
        instance as unknown as { exports: { memory: WebAssembly.Memory; _start: () => unknown } },
      );
      if (code !== 0) throw new ToolFailure(tool, code, [...out, ...err].join('\n'));
      return out.join('\n');
    },
  };
}
