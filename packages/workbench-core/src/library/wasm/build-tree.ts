// The files of one module build: an in-memory tree of absolute paths that the tools see as their file system. The worker serves it to WASI
// (wasi-tools.ts); the tests use `memoryTree`.

export interface BuildTree {
  /** Writes a file, making its folders. */
  put(path: string, bytes: Uint8Array): void;
  /** The bytes of a file; throws when there is none. */
  get(path: string): Uint8Array;
  /** Makes a folder (and the folders above it). */
  mkdir(path: string): void;
  /** The paths of the files under a folder, at any depth, sorted; empty for a folder that is not there. */
  list(dir: string): string[];
}

/** The parts of a path, with `.` and `..` resolved. */
export function pathParts(path: string): string[] {
  const parts: string[] = [];
  for (const p of path.split('/')) {
    if (p === '' || p === '.') continue;
    if (p === '..') parts.pop();
    else parts.push(p);
  }
  return parts;
}

export const normalize = (path: string): string => '/' + pathParts(path).join('/');

export function memoryTree(): BuildTree & { readonly files: ReadonlyMap<string, Uint8Array> } {
  const files = new Map<string, Uint8Array>();
  return {
    files,
    put: (path, bytes) => void files.set(normalize(path), bytes),
    get(path) {
      const f = files.get(normalize(path));
      if (!f) throw new Error(`no file ${normalize(path)}`);
      return f;
    },
    mkdir: () => {},
    list(dir) {
      const prefix = normalize(dir).replace(/\/$/, '') + '/';
      return [...files.keys()].filter((p) => p.startsWith(prefix)).sort();
    },
  };
}
