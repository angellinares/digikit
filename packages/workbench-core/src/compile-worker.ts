/// <reference lib="webworker" />
// The compile worker: runs the module build (library/wasm/module-build.ts) off the main thread. It gets the compiled tools once (`init`), then one
// `.dkmod` per `compile`; each compile starts from a fresh tree of the inputs, so nothing of one module is in the next.
import { CompileError } from './library/module-compiler.ts';
import { readFileBundle } from './library/wasm/file-bundle.ts';
import type { CompileReply, CompileRequest } from './library/wasm/compile-protocol.ts';
import { ROOT, buildDkm } from './library/wasm/module-build.ts';
import { patchkitTools } from './library/wasm/patchkit-tools.ts';
import { wasiToolRunner, wasiTree } from './library/wasm/wasi-tools.ts';
import type { PatchkitTools, ToolName } from './library/wasm/tools.ts';

interface Ready {
  tools: Record<ToolName, WebAssembly.Module>;
  patchkit: PatchkitTools;
  inputs: Map<string, Uint8Array>;
}

const reply = (message: CompileReply, transfer: Transferable[] = []) => postMessage(message, { transfer });

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function start(): (request: CompileRequest) => Promise<void> {
  let ready: Ready | undefined;
  return async (request) => {
    if (request.type === 'init') {
      try {
        const patchkit = patchkitTools(await WebAssembly.instantiate(request.patchkit, {}));
        ready = { tools: request.tools, patchkit, inputs: readFileBundle(request.inputs) };
        reply({ type: 'ready' });
      } catch (e) {
        reply({ type: 'init-failed', error: messageOf(e) });
      }
      return;
    }
    if (!ready) {
      reply({ type: 'failed', id: request.id, error: 'The compile worker was not started.', compile: false });
      return;
    }
    try {
      const tree = wasiTree();
      for (const [path, bytes] of ready.inputs) tree.put(path.startsWith('/') ? path : `${ROOT}/${path}`, bytes);
      const { dkm, addrmap, log } = await buildDkm({
        dkmod: request.dkmod,
        device: request.device,
        tools: wasiToolRunner(ready.tools, tree),
        patchkit: ready.patchkit,
        tree,
      });
      reply({ type: 'built', id: request.id, dkm, addrmap, log }, [dkm.buffer]);
    } catch (e) {
      reply({ type: 'failed', id: request.id, error: messageOf(e), compile: e instanceof CompileError });
    }
  };
}

const handle = start();
self.onmessage = ({ data }: MessageEvent<CompileRequest>) => void handle(data);
