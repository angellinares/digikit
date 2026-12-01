// Turning a `.dkmod` into the `.dkm` of one device. The desktop app compiles with the native toolchain, the site with the toolchain as WebAssembly;
// the library only knows this interface (docs/plans/module-distribution.md, "Compile on import, cached").

export interface CompileResult {
  /** The built module file. */
  dkm: Uint8Array;
  /** The module's address map (docs/ADDRMAP.md): the JSON `patchkit pack --addrmap` writes for this build, for the module's symbols in the profiler and the logs. */
  addrmap?: string;
  /** What the toolchain said (warnings included). */
  log: string;
}

/** A compile that failed; `message` is the toolchain's log. */
export class CompileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CompileError';
  }
}

/**
 * Gives the compiler when a build needs it, not when the app starts: the toolchain may be built in the background by then. Undefined where the app has no
 * compiler; it may throw `CompileError` with the reason (and what to run).
 */
export type CompilerProvider = () => Promise<ModuleCompiler | undefined>;

export interface ModuleCompiler {
  /** Names the toolchain and its version: a different toolchain builds again (part of the build cache key). */
  readonly toolchainId: string;
  /** Compiles the `.dkmod` for the device id (`[device] short` of a `devices/*.toml` file); throws `CompileError` when the module does not build. */
  compile(dkmod: Uint8Array, device: string): Promise<CompileResult>;
}
