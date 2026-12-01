// The read audit (docs/TESTING.md "Read audit"): active only when DIGI_READ_AUDIT=<dir> is set. During one test file it records the repository
// files the test process reads (fs reads, directory listings) and the modules Vitest loaded, and writes them as <dir>/<test file>.json when the
// file ends. `node tools/nx/read-audit.mjs <dir>` compares them with the task's cache inputs. Reads by child processes (patchkit, the daemon) are not seen.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { afterAll } from 'vitest';
import { fileURLToPath } from 'node:url';

const dir = process.env.DIGI_READ_AUDIT;

// a string, not a URL object: the web-wasm project runs in a DOM environment whose URL class fileURLToPath rejects
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const reads = new Set<string>();

/** The repository-relative path of a path an fs call names, or null outside the repository. A directory listing ends in `/`. */
export function repoPath(file: unknown, listing = false): string | null {
  if (file instanceof URL) file = fileURLToPath(file);
  if (typeof file !== 'string' && !Buffer.isBuffer(file)) return null;
  const full = path.resolve(String(file));
  const rel = path.relative(root, full);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return listing ? `${rel}/` : rel;
}

const readOnly = (flags: unknown) => flags === undefined || flags === 'r' || flags === fs.constants.O_RDONLY;

function install() {
  const note = (file: unknown, listing = false) => {
    const rel = repoPath(file, listing);
    if (rel) reads.add(rel);
  };
  // [function, index of the path argument, listing]
  const sync: [keyof typeof fs, boolean][] = [
    ['readFileSync', false],
    ['readdirSync', true],
    ['createReadStream', false],
  ];
  for (const [name, listing] of sync) {
    const original = fs[name] as (...args: unknown[]) => unknown;
    (fs as unknown as Record<string, unknown>)[name] = function (this: unknown, ...args: unknown[]) {
      note(args[0], listing);
      return original.apply(this, args);
    };
  }
  const open = fs.openSync;
  fs.openSync = function (this: unknown, file: fs.PathLike, flags: fs.OpenMode = 'r', mode?: fs.Mode | null) {
    if (readOnly(flags)) note(file);
    return open.call(this, file, flags, mode);
  } as typeof fs.openSync;
  const promises = fs.promises as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  for (const [name, listing] of [['readFile', false] as const, ['readdir', true] as const]) {
    const original = promises[name]!;
    promises[name] = function (this: unknown, ...args: unknown[]) {
      note(args[0], listing);
      return original.apply(this, args);
    };
  }
  syncBuiltinESMExports();
}

/** The files of the modules Vitest evaluated for this test file (its import closure as it ran). */
function loadedModules(): string[] {
  const worker = (globalThis as { __vitest_worker__?: { evaluatedModules?: { idToModuleMap?: Map<string, unknown> } } })
    .__vitest_worker__;
  const ids = [...(worker?.evaluatedModules?.idToModuleMap?.keys() ?? [])];
  return (
    ids
      .map((id) => id.replace(/^\/@fs/, '').split('?')[0]!)
      // a Node builtin (`crypto`, `node:fs`) is no file: a relative id would resolve against the working directory; this file only records
      .filter((id) => path.isAbsolute(id))
      .map((id) => repoPath(id))
      .filter(
        (p): p is string => p !== null && !p.includes('node_modules/') && p !== 'tests/regression/read-audit-setup.ts',
      )
  );
}

if (dir) {
  install();
  afterAll(() => {
    const worker = (globalThis as { __vitest_worker__?: { filepath?: string } }).__vitest_worker__;
    const testFile = repoPath(worker?.filepath) ?? 'unknown';
    const body = {
      testFile,
      project: process.env.NX_TASK_TARGET_PROJECT ?? null,
      target: process.env.NX_TASK_TARGET_TARGET ?? null,
      device: process.env.DIGI_DEVICE ?? null,
      reads: [...reads].sort(),
      modules: [...new Set(loadedModules())].sort(),
    };
    fs.mkdirSync(dir, { recursive: true });
    // the writes below go through the patched fs but name no repository file that counts: the audit directory is ignored by the compare step
    fs.writeFileSync(
      path.join(dir, `${testFile.replaceAll('/', '__')}.${body.device ?? 'x'}.json`),
      JSON.stringify(body, null, 2),
    );
  });
}
