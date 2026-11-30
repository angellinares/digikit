// A ModuleCompiler for tests: builds nothing, answers with the file `build` makes of the package, and records each call.
import { CompileError, type CompileResult, type ModuleCompiler } from './module-compiler.ts';

export class FakeCompiler implements ModuleCompiler {
  readonly toolchainId: string;
  /** The device of each compile, in order. */
  readonly calls: string[] = [];
  readonly #build: (dkmod: Uint8Array, device: string) => Uint8Array;
  readonly #fail: (dkmod: Uint8Array, device: string) => string | undefined;

  constructor(options: {
    toolchainId?: string;
    /** The `.dkm` of a package for a device. */
    build: (dkmod: Uint8Array, device: string) => Uint8Array;
    /** A compile error text for a package that does not build, else undefined. */
    fail?: (dkmod: Uint8Array, device: string) => string | undefined;
  }) {
    this.toolchainId = options.toolchainId ?? 'fake-1';
    this.#build = options.build;
    this.#fail = options.fail ?? (() => undefined);
  }

  async compile(dkmod: Uint8Array, device: string): Promise<CompileResult> {
    this.calls.push(device);
    const why = this.#fail(dkmod, device);
    if (why !== undefined) throw new CompileError(why);
    return { dkm: this.#build(dkmod, device), addrmap: `{"fake":"${device}"}`, log: `fake compile for ${device}` };
  }
}
