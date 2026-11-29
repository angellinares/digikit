// The messages between the page and the compile worker (src/compile-worker.ts).
import type { ToolName } from './tools.ts';

export type CompileRequest =
  /** The compiled tools and patchkit.wasm (modules travel to a worker as they are), and the build inputs bundle (file-bundle.ts). */
  | { type: 'init'; tools: Record<ToolName, WebAssembly.Module>; patchkit: WebAssembly.Module; inputs: Uint8Array }
  | { type: 'compile'; id: number; dkmod: Uint8Array; device: string };

export type CompileReply =
  | { type: 'ready' }
  | { type: 'init-failed'; error: string }
  | { type: 'built'; id: number; dkm: Uint8Array; addrmap?: string; log: string }
  /** `compile`: the module does not build (the text is the toolchain's), as opposed to a failure of the worker itself. */
  | { type: 'failed'; id: number; error: string; compile: boolean };
