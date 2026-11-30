import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { repoRoot } from './firmware-inputs.ts';

/** How a host C program is built: the owner's sources, include paths and defines. Relative paths resolve against the repository root. */
export interface CHarnessOptions {
  sources: string[];
  includes?: string[];
  /** `NAME` or `NAME=value`, without `-D`. */
  defines?: string[];
  /** The language standard; `null` leaves the compiler default. */
  std?: string | null;
  /** The warning flags; the default is `-Wall -Wextra -Werror`. */
  warnings?: string[];
  optimize?: string;
}

export interface CRunOptions {
  args?: string[];
  /** The lines written to stdin, one per line. */
  input?: string[];
  timeoutMs?: number;
}

export interface CRun {
  status: number;
  stdout: string;
  stderr: string;
  /** The lines of stdout. */
  lines: string[];
}

export interface CHarness {
  /** Runs the program; a non-zero exit throws with its output unless `allowFailure` is set. */
  run(options?: CRunOptions & { allowFailure?: boolean }): CRun;
}

const HOST_CC = process.env.CC ?? 'cc';

function absolute(p: string): string {
  return path.isAbsolute(p) ? p : path.join(repoRoot(), p);
}

function flags(options: CHarnessOptions): string[] {
  return [
    ...(options.std === null ? [] : [`-std=${options.std ?? 'c11'}`]),
    ...(options.warnings ?? ['-Wall', '-Wextra', '-Werror']),
    ...(options.optimize ? [options.optimize] : []),
    ...(options.defines ?? []).map((d) => `-D${d}`),
    ...(options.includes ?? []).flatMap((i) => ['-I', absolute(i)]),
  ];
}

/** The headers and sources the program reads, from the compiler's own dependency scan. */
function dependencies(args: string[], sources: string[]): string[] {
  const scan = execFileSync(HOST_CC, ['-MM', ...args, ...sources], { encoding: 'utf8', timeout: 25_000 });
  return scan
    .replace(/\\\n/g, ' ')
    .split(/\s+/)
    .filter((t) => t && !t.endsWith(':'))
    .sort();
}

/**
 * Builds a host C program once per content: the binary lives in `$TMPDIR/digikit-c-harness/<hash>`, where the hash covers the compiler
 * flags and every file the compiler reads, so a rerun with no change compiles nothing. Throws with the compiler's output on failure.
 */
export function buildCHarness(options: CHarnessOptions): CHarness {
  const sources = options.sources.map(absolute);
  const args = flags(options);
  const hash = createHash('sha256');
  hash.update(execFileSync(HOST_CC, ['--version'], { encoding: 'utf8' }));
  hash.update(JSON.stringify(args));
  for (const file of new Set([...sources, ...dependencies(args, sources)])) {
    hash.update(file);
    hash.update(fs.readFileSync(file));
  }
  const dir = path.join(os.tmpdir(), 'digikit-c-harness', hash.digest('hex').slice(0, 24));
  const binary = path.join(dir, 'harness');
  if (!fs.existsSync(binary)) {
    fs.mkdirSync(dir, { recursive: true });
    const partial = `${binary}.${process.pid}`;
    const build = spawnSync(HOST_CC, [...args, ...sources, '-o', partial], { encoding: 'utf8', timeout: 60_000 });
    if (build.status !== 0)
      throw new Error(`${HOST_CC} failed for ${sources.join(' ')}:\n${build.stdout}${build.stderr}`);
    fs.renameSync(partial, binary);
  }
  return {
    run({ args: argv = [], input, timeoutMs = 60_000, allowFailure = false } = {}) {
      const done = spawnSync(binary, argv, {
        encoding: 'utf8',
        timeout: timeoutMs,
        ...(input ? { input: `${input.join('\n')}\n` } : {}),
      });
      if (done.error) throw done.error;
      const status = done.status ?? -1;
      if (status !== 0 && !allowFailure) {
        throw new Error(`${path.basename(sources[0] ?? 'harness')} exited ${status}:\n${done.stdout}${done.stderr}`);
      }
      return {
        status,
        stdout: done.stdout,
        stderr: done.stderr,
        lines: done.stdout === '' ? [] : done.stdout.replace(/\n$/, '').split('\n'),
      };
    },
  };
}

/** Parses a `name key=value key=value` line into its pairs (the name has no `=`). */
export function keyValues(line: string): Record<string, string> {
  const pairs: Record<string, string> = {};
  for (const token of line.split(/\s+/)) {
    const at = token.indexOf('=');
    if (at > 0) pairs[token.slice(0, at)] = token.slice(at + 1);
  }
  return pairs;
}
