// The compiler of an app whose toolchain may still be building in the background (`mise run wb` builds the assets while the window is open): resolved at
// the first build, not at startup, and waited for while the build runs.
import { CompileError, type CompilerProvider, type ModuleCompiler } from '../module-compiler.ts';

export interface WaitingCompilerDeps {
  /** The compiler when the toolchain files are there, else undefined (`wasmModuleCompilerIfAvailable`). */
  resolve(): Promise<ModuleCompiler | undefined>;
  /** Whether the toolchain is still being built (`Host.firmware.assetsBuilding`). */
  building(): Promise<boolean>;
  /** Shown while waiting. */
  note?(text: string | undefined): void;
  /** Waits between two looks at the build (default: a timer). */
  sleep?(ms: number): Promise<void>;
  /** The longest wait for the build, in ms (default 30 minutes: a cold toolchain build is slow). */
  waitMs?: number;
  /** The time between two looks, in ms (default 1000). */
  pollMs?: number;
}

export const WAITING_NOTE = 'Waiting for the module compiler to finish building…';

/** A provider that keeps the compiler once it has one; while there is none and the build runs it waits, bounded; with no build running it fails with what to run. */
export function waitingCompiler(deps: WaitingCompilerDeps): CompilerProvider {
  const { waitMs = 30 * 60_000, pollMs = 1000 } = deps;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let have: ModuleCompiler | undefined;
  return async () => {
    if (have) return have;
    let waited = 0;
    try {
      for (;;) {
        have = await deps.resolve();
        if (have) return have;
        if (!(await deps.building())) {
          // the build may have ended between the two looks
          have = await deps.resolve();
          if (have) return have;
          throw new CompileError('the module compiler is not built: run `mise run wb:toolchain`, then try again');
        }
        if (waited >= waitMs) {
          throw new CompileError(
            `the module compiler is still building after ${Math.round(waitMs / 60_000)} minutes (see out/native/run/wb-assets.log); try again when it finishes`,
          );
        }
        deps.note?.(WAITING_NOTE);
        await sleep(pollMs);
        waited += pollMs;
      }
    } finally {
      deps.note?.(undefined);
    }
  };
}
