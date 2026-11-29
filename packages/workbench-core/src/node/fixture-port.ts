// The prepared-fixture port of the NodeHost: the stdio protocol (JSON lines, replies in any order) of the `dsp-fixture` binary, the native core
// the desktop app wraps as Tauri commands. The child starts at the first `prepare` and ends with the host (`close()`): stdin closes so the binary
// finishes its requests and releases its run, then it is killed after a bounded wait.
import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import {
  takeCheckRequest,
  type FixturePhase,
  type FixtureRpcMethod,
  type PreparedTargetFixture,
  type TargetFixtureHost,
} from '../host/target-fixture.ts';

const STDERR_TAIL = 4000;
const CLOSE_WAIT_MS = 15_000;
/** A call the binary does not bound itself (`open` has its own native boot limit) fails after this. */
const CALL_TIMEOUT_MS = 120_000;
/** The port carries stereo float32 PCM at 48 kHz only. */
const TAKE_RATE = 48_000;

export interface FixtureLaunch {
  /** The `dsp-fixture` binary, or the argv of a stand-in. */
  command: string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  closeWaitMs?: number;
  callTimeoutMs?: number;
}

export interface FixtureBridge extends TargetFixtureHost {
  /** End stdin so the binary releases its runs, wait a bounded time, then kill it. */
  shutdown(): Promise<void>;
  /** The child has exited (or never started): a later `prepare` needs a new one. */
  exited(): boolean;
}

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

const bytes = (b64: string): ArrayBuffer => {
  const buffer = Buffer.from(b64, 'base64');
  return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer;
};

/** The `TargetFixtureHost` port over the stdio protocol of the `dsp-fixture` binary (JSON lines, replies in any order). */
export function spawnFixtureBridge(options: FixtureLaunch): FixtureBridge {
  const [bin, ...args] = options.command;
  if (!bin) throw new Error('The fixture command is empty.');
  const child: ChildProcess = spawn(bin, args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const pending = new Map<number, Pending>();
  let next = 1;
  let tail = '';
  let exited: Error | undefined;
  let exitCode: Promise<void> | undefined;

  child.stderr!.setEncoding('utf8');
  child.stderr!.on('data', (chunk: string) => {
    tail = (tail + chunk).slice(-STDERR_TAIL);
  });
  const failAll = (error: Error) => {
    exited ??= error;
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
  };
  createInterface({ input: child.stdout! }).on('line', (line) => {
    let reply: { id?: number; ok?: unknown; error?: string };
    try {
      reply = JSON.parse(line);
    } catch {
      return;
    }
    const entry = reply.id === undefined ? undefined : pending.get(reply.id);
    if (!entry) return;
    pending.delete(reply.id!);
    if (typeof reply.error === 'string') entry.reject(new Error(reply.error));
    else entry.resolve(reply.ok);
  });
  const done = new Promise<void>((resolve) => {
    child.once('error', (error) => {
      failAll(new Error(`Could not start the fixture binary: ${error.message}`));
      resolve();
    });
    child.once('close', (code, signal) => {
      const detail = tail.trim();
      failAll(
        new Error(`The fixture binary exited (${signal ?? `code ${code}`}).${detail ? ` Log tail: ${detail}` : ''}`),
      );
      resolve();
    });
  });
  child.stdin!.on('error', () => {});

  const call = <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (exited) return Promise.reject(exited);
    const id = next++;
    return new Promise<T>((resolve, reject) => {
      const limit = method === 'open' ? undefined : (options.callTimeoutMs ?? CALL_TIMEOUT_MS);
      const timer = limit
        ? setTimeout(() => {
            if (pending.delete(id))
              reject(new Error(`The fixture binary did not answer ${method} within ${limit} ms.`));
          }, limit)
        : undefined;
      pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          (resolve as (value: unknown) => void)(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      child.stdin!.write(JSON.stringify({ id, method, params }) + '\n', (error) => {
        if (error && pending.delete(id)) {
          clearTimeout(timer);
          reject(new Error(`Could not reach the fixture binary: ${error.message}`));
        }
      });
    });
  };

  return {
    prepare: (module, device, options) =>
      call<PreparedTargetFixture>('prepare', { module, device, project_flow: options?.projectFlow === true }),
    open: async (run, phase: FixturePhase) => void (await call('open', { run, phase })),
    rpc: <T>(run: string, method: FixtureRpcMethod, params?: Record<string, unknown>) =>
      call<T>('rpc', { run, method, ...(params ? { params } : {}) }),
    captureStart: (run) => call<number>('capture_start', { run }),
    captureFinish: async (run, id, cancel) => {
      const { pcm_b64 } = await call<{ pcm_b64: string }>('capture_finish', { run, id, cancel });
      return bytes(pcm_b64 ?? '');
    },
    reserveRun: (module, device) => call<{ run: string; folder: string }>('reserve_run', { module, device }),
    publishTake: async (run, name, pcm) => {
      await call('publish_take', { run, name, rate: TAKE_RATE, pcm_b64: Buffer.from(pcm).toString('base64') });
    },
    publishReport: (run, json) => call<string>('publish_report', { run, json }),
    publishScreen: (run) => call<string>('publish_screen', { run }),
    close: async (run) => void (await call('close', { run })),
    release: (run) => call<{ folder: string; pending?: boolean }>('release', { run }),
    checkTakes: (checks, takes) => call('check_takes', takeCheckRequest(checks, takes)),
    exited: () => exited !== undefined,
    shutdown: async () => {
      exitCode ??= (async () => {
        child.stdin!.end();
        const timer = setTimeout(() => child.kill('SIGKILL'), options.closeWaitMs ?? CLOSE_WAIT_MS);
        await done;
        clearTimeout(timer);
      })();
      await exitCode;
    },
  };
}

/** What a host needs to start the binary for a device: the command, its environment (the SHARC core library of that device) and folder. */
/** `device` is undefined for a check of takes, which needs no emulator core. */
export type FixtureLauncher = (device?: string) => FixtureLaunch;

/** The port that starts the binary at the first `prepare` (and again when the device changes); `shutdown()` ends it. */
export function lazyFixturePort(launcher: FixtureLauncher): FixtureBridge {
  let current: { device: string | undefined; bridge: FixtureBridge } | undefined;
  const live = (): FixtureBridge => {
    if (!current) throw new Error('The fixture binary has not been started: call prepare first.');
    return current.bridge;
  };
  return {
    async prepare(module, device, options) {
      // A binary that died is replaced here; runs of the dead one are gone with it.
      if (current && (current.device !== device || current.bridge.exited())) await this.shutdown();
      current ??= { device, bridge: spawnFixtureBridge(launcher(device)) };
      return current.bridge.prepare(module, device, options);
    },
    open: async (run, phase) => live().open(run, phase),
    rpc: async (run, method, params) => live().rpc(run, method, params),
    captureStart: async (run) => live().captureStart(run),
    captureFinish: async (run, id, cancel) => live().captureFinish(run, id, cancel),
    reserveRun: async (module, device) => live().reserveRun(module, device),
    publishTake: async (run, name, pcm) => live().publishTake(run, name, pcm),
    publishReport: async (run, json) => live().publishReport(run, json),
    publishScreen: async (run) => live().publishScreen(run),
    close: async (run) => live().close(run),
    release: async (run) => live().release(run),
    async checkTakes(checks, takes) {
      // Stateless: no run and no device, so the binary may start for the check alone (a later `prepare` for a device replaces it).
      if (current?.bridge.exited()) await this.shutdown();
      current ??= { device: undefined, bridge: spawnFixtureBridge(launcher(undefined)) };
      return current.bridge.checkTakes(checks, takes);
    },
    exited: () => current?.bridge.exited() ?? true,
    async shutdown() {
      const old = current;
      current = undefined;
      await old?.bridge.shutdown();
    },
  };
}
