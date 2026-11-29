// What the module build calls: the five GNU tools as WebAssembly and patchkit.wasm. The build (module-build.ts) knows only these interfaces; the worker
// gives them real instances (wasi-tools.ts, patchkit-tools.ts), the tests give fakes.
import type { DkmodInfo } from '../dkmod-reader.ts';

export type ToolName = 'cc1' | 'as' | 'ld' | 'nm' | 'objcopy';

/** A tool that exited with an error: its output is the compiler's message. */
export class ToolFailure extends Error {
  constructor(
    readonly tool: ToolName,
    readonly code: number,
    output: string,
  ) {
    super(`${tool} failed (${code}):\n${output}`);
    this.name = 'ToolFailure';
  }
}

/** One tool run: a fresh instance with the build tree as its file system. */
export interface ToolRunner {
  /** Runs `tool` with `args`; resolves with what it printed on stdout and throws `ToolFailure` for a non-zero exit. */
  run(tool: ToolName, args: string[]): Promise<string>;
}

/** The text of a failed call into patchkit (the message `pk_err_*` holds). */
export class PatchkitFailure extends Error {
  constructor(call: string, message: string) {
    super(`${call}: ${message}`);
    this.name = 'PatchkitFailure';
  }
}

/** What a module's Workbench declaration (`workbench.toml`, `workbench/*.proto`) adds to its build (`pk_workbench_files`). */
export interface WorkbenchFiles {
  /** The generated C files by name (`workbench_descriptor.h`, `workbench_queries.h` and `.c`), which go into the module's `build/gen/`. */
  files: Record<string, string>;
  /** The least runtime the declaration needs; the pack records it. */
  runtime_floor: number;
  /** The descriptor bytes (the protected-window check leaves them out of its scan). */
  descriptor: number[] | null;
  /** The generated query source, which is compiled with the module's first C object. */
  query_source: string | null;
}

/** The calls of patchkit.wasm that the build makes (packages/patchkit/src/wasm.rs). */
export interface PatchkitTools {
  /** The checked package: identity and manifest (`pk_dkmod_read`). */
  dkmodInfo(dkmod: Uint8Array): DkmodInfo;
  /** The package's files without `package.toml` and the page bundle (`pk_dkmod_files`). */
  dkmodFiles(dkmod: Uint8Array): Map<string, Uint8Array>;
  /** The text of `build/gen/module_ids.h` for a manifest (empty when the module has none). */
  moduleIds(manifest: string, id: string): string;
  /** The generated Workbench files of the package, made from its `workbench.toml` and `workbench/*.proto`; null when it has neither. */
  workbench(dkmod: Uint8Array): WorkbenchFiles | null;
  /** A SHARC+ object (`.dko.json` text) from source texts and the include files by name. */
  sharcObject(input: { sources: string[]; includes: Record<string, string>; defines: string[] }): string;
  /** A ColdFire object (`.dko.json` text) from a merged ELF. */
  cfObject(elf: Uint8Array, meta: { source_sha256: string; toolchain: Record<string, never> }): string;
  /** The module of the bundle as a `.dkm` for the device, and its address map (the JSON text of `patchkit pack --addrmap`). */
  pack(
    bundle: {
      ports: never[];
      modules: {
        manifest: string;
        files: Record<string, string>;
        /** What `workbench` returned: the runtime floor and the descriptor of the declaration. */
        workbench?: Pick<WorkbenchFiles, 'runtime_floor' | 'descriptor'>;
      }[];
    },
    id: string,
    device: string,
  ): { dkm: Uint8Array; addrmap: string };
}
