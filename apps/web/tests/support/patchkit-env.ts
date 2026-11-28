// What the tests that compare patchkit.wasm (or another wasm) with the patchkit command line share: the repository root, the wasm, the stock images
// and a Python module runner. The tests skip when the wasm, an image or the CLI is absent.
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildModuleData } from '../../scripts/gen-modules.mjs';

export const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
export const wasmPath = join(root, 'apps/web/public/patchkit.wasm');
/** The stock images: $DIGI_FIRMWARE_DIR (relative to the repository root), else firmware/ (as tools/firmware/config.py). */
export const firmwareDir = process.env.DIGI_FIRMWARE_DIR
  ? resolve(root, process.env.DIGI_FIRMWARE_DIR)
  : join(root, 'firmware');
export const images: Record<'dt2' | 'dn2', string> = {
  dt2: join(firmwareDir, 'Digitakt_II_OS1.17.syx'),
  dn2: join(firmwareDir, 'Digitone_II_OS1.12.syx'),
};
/** The wasm and both stock images are present. */
export const haveWasmAndImages = [wasmPath, ...Object.values(images)].every(existsSync);

/** Run `python -m <module> args...` from the repository root and return its output. */
export const py = (module: string, ...args: string[]): string =>
  execFileSync('uv', ['run', 'python', '-m', module, ...args], {
    cwd: root,
    env: { ...process.env, PYTHONPATH: root },
    encoding: 'utf8',
    maxBuffer: 1 << 28,
  });

/** The prebuilt patchkit binary: `DIGI_PATCHKIT`, else dist/patchkit/patchkit (`nx run patchkit:cli`; the `test-wasm` target depends on it). */
export const patchkitBinary = (): string => {
  const binary = process.env.DIGI_PATCHKIT || join(root, 'dist/patchkit/patchkit');
  if (!existsSync(binary)) throw new Error(`missing ${binary}: run nx run patchkit:cli`);
  return binary;
};

/** Run `patchkit --root <repository> args...` and return its stdout. */
export const patchkit = (...args: string[]): string =>
  execFileSync(patchkitBinary(), ['--root', root, ...args], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 1 << 28,
  });

/** A new temporary directory. */
export const workDir = (prefix: string): string => mkdtempSync(join(tmpdir(), prefix));

/** The whole module bundle (every device, with the test fixtures) built by the Nx target `modules-bundle` (`gen-modules.mjs --test-bundle`); the tests only read it. */
export const testBundlePath = join(root, 'dist/web-test/bundle.json');
export const siteModulesDir = join(root, 'apps/web/public/modules');
export const readTestBundle = (): any => {
  if (!existsSync(testBundlePath)) throw new Error(`missing ${testBundlePath}: run nx run @digi/web:modules-bundle`);
  return JSON.parse(readFileSync(testBundlePath, 'utf8'));
};

/** The module bundle at `<dir>/bundle.json`: a copy of the built one; with `extraRoots` (generated oracles) it is built here, since only the tests that use oracles need that. */
export function writeBundle(dir: string, extraRoots: string[] = []): string {
  const path = join(dir, 'bundle.json');
  if (extraRoots.length) writeFileSync(path, JSON.stringify(buildModuleData(root, undefined, { extraRoots }).bundle));
  else copyFileSync(testBundlePath, path);
  return path;
}

/** A file as plain bytes (what the wasm loaders take). */
export const readBytes = (path: string): Uint8Array<ArrayBuffer> => new Uint8Array(readFileSync(path));

/** Every module.toml under `dir` (default: the repository's module roots, excluding test fixtures). */
export const manifestFiles = (dir?: string): string[] =>
  dir === undefined
    ? ['modules', 'runtime', 'services'].flatMap((r) => manifestFiles(join(root, r)))
    : readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? manifestFiles(join(dir, e.name)) : e.name === 'module.toml' ? [join(dir, e.name)] : [],
      );
