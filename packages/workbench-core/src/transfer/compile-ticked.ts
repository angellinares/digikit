// Compile on install: the library lists source modules (an imported package or a repository folder) from their manifests; the ones the user ticked are
// compiled for the connected device when they are installed, and only those. A module that does not compile is told in the Log (`compile-failed`, with the
// compiler's log) and left out; the others go on.
import { libraryModule, type LibraryModule } from '../modules/dktransfer.ts';
import type { Needs } from '../modules/fit.ts';
import { CompileError } from '../library/module-compiler.ts';
import type { LibraryFile } from './env.ts';
import type { TransferEvent } from '../modules/dktransfer.ts';

export interface CompiledSelection {
  /** The library with each ticked source module replaced by its `.dkm` (one that failed stays as its uncompiled row). */
  library: LibraryModule[];
  /** The ids that did not compile. */
  failed: string[];
}

/**
 * `listed` (the rows of the scan `files`) with the modules of `ids` that are uncompiled compiled: `read(path)` of the library gives their `.dkm` (it compiles
 * for the device and keeps the build). `build` is emitted before each compile. Anything but a `CompileError` is thrown.
 */
export async function compileTicked(
  listed: LibraryModule[],
  files: LibraryFile[],
  ids: string[],
  read: (path: string) => Promise<Uint8Array>,
  needsOf: (file: Uint8Array) => Needs | null,
  emit: (e: TransferEvent) => void,
): Promise<CompiledSelection> {
  const failed: string[] = [];
  const library: LibraryModule[] = [];
  for (const m of listed) {
    const file = m.uncompiled && ids.includes(m.id) ? files.find((f) => f.uncompiled?.id === m.id) : undefined;
    if (!file) {
      library.push(m);
      continue;
    }
    emit({ event: 'build', id: m.id });
    try {
      const compiled = await libraryModule(await read(file.path), needsOf);
      if (!compiled) throw new CompileError(`the compiler produced no .dkm file for ${m.id}`);
      library.push(compiled);
    } catch (e) {
      if (!(e instanceof CompileError)) throw e;
      emit({ event: 'compile-failed', id: m.id, log: e.message });
      failed.push(m.id);
      library.push(m);
    }
  }
  return { library, failed };
}
