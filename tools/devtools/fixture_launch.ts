// How the CLI provides the `dsp-fixture` binary and the SHARC core library env to the NodeHost (`dspFixture` option): cargo and uv run here, never in workbench-core.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { coreLibEnv } from '../../packages/test-support/src/firmware-inputs.ts';
import type { FixtureLauncher } from '../../packages/workbench-core/src/node/fixture-port.ts';

const ROOT = path.resolve(import.meta.dirname, '../..');

/** The `dsp-fixture` binary: `DIGI_DSP_FIXTURE_BIN`, else the release build (built on demand into the no-core target dir). */
export function resolveFixtureBinary(env: NodeJS.ProcessEnv = process.env): string {
  if (env.DIGI_DSP_FIXTURE_BIN) return env.DIGI_DSP_FIXTURE_BIN;
  const rustEnv = ['tools/nx/rust-env.mjs', '--', 'cargo'];
  const build = spawnSync(
    'node',
    [...rustEnv, 'build', '--offline', '--release', '-p', 'dsp-fixture', '--features', 'sharc', '--bin', 'dsp-fixture'],
    { cwd: ROOT, stdio: ['ignore', 2, 2], env },
  );
  if (build.status !== 0) throw new Error('Building dsp-fixture failed.');
  const meta = spawnSync('node', [...rustEnv, 'metadata', '--offline', '--format-version', '1', '--no-deps'], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 64 << 20,
    env,
  });
  if (meta.status !== 0) throw new Error('cargo metadata failed.');
  const target = (JSON.parse(meta.stdout.slice(meta.stdout.indexOf('{'))) as { target_directory: string })
    .target_directory;
  const binary = path.join(target, 'release', 'dsp-fixture');
  if (!existsSync(binary)) throw new Error(`${binary} is missing after the build.`);
  return binary;
}

/** `DIGI_SHARC_CORE_LIB_<DEV>` for the child: from the environment or `dist/daemons.json`, else the store (`verify_build cores`). */
export function fixtureCoreEnv(device: string, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const key = `DIGI_SHARC_CORE_LIB_${device.toUpperCase()}`;
  if (env[key]) return {};
  const known = coreLibEnv(device as Parameters<typeof coreLibEnv>[0], env);
  if (known[key]) return known;
  const dir = mkdtempSync(path.join(tmpdir(), 'digikit-cores-'));
  try {
    const file = path.join(dir, 'env.json');
    const done = spawnSync(
      'uv',
      [
        'run',
        '--no-sync',
        'python',
        '-m',
        'tools.devtools.verify_build',
        'cores',
        '--device',
        device,
        '--env-out',
        file,
      ],
      { cwd: ROOT, stdio: ['ignore', 2, 2], env },
    );
    if (done.status !== 0) throw new Error('verify_build cores failed.');
    return JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The launcher of the real binary for `createNodeHost({ dspFixture })`; the build runs at the first `prepare`. */
export function fixtureLauncher(env: NodeJS.ProcessEnv = process.env): FixtureLauncher {
  return (device) => ({
    command: [resolveFixtureBinary(env)],
    cwd: ROOT,
    env: { ...env, ...(device ? fixtureCoreEnv(device, env) : {}) },
  });
}
