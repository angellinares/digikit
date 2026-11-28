import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { connect, readSocket, type Client } from '../../packages/control-client/src/index.ts';
import { DkSession, EmuUsbTransport, emulatedClock, emulatedProbe } from '../../packages/dk-session/src/index.ts';

type Phase = 'selected' | 'baseline';

interface Options {
  root: string;
  module: string;
  device: string;
  out: string;
  signal?: AbortSignal;
  remote?: boolean;
  /** Additional card modules, with `*` to select them in both phases. */
  supportStore?: readonly string[];
}

export interface TargetFixture {
  runDir: string;
  phase: Phase;
  client: Client;
  session: DkSession;
}

const READY = 'target fixture ready';
const STARTUP_MS = 6 * 60_000;
const CONNECT_MS = 15_000;
const STOP_MS = 15_000;

/** Boot and operate a private card and daemon for one target test phase. */
export async function withTargetFixture<T>(
  options: Options,
  run: (fixture: TargetFixture) => Promise<T>,
  phase: Phase = 'selected',
): Promise<T> {
  const { root, module, device, signal, remote, supportStore = [] } = options;
  signal?.throwIfAborted();
  const out = path.resolve(root, options.out);
  await mkdir(out, { recursive: true });
  const runDir = await mkdtemp(path.join(out, '.target-'));
  try {
    signal?.throwIfAborted();
    const store = [
      module + (phase === 'selected' ? '*' : ''),
      'digikit/debug*',
      ...(remote ? ['digikit/remote*'] : []),
      ...supportStore,
    ];
    const child = spawn(
      'uv',
      [
        'run',
        '--no-sync',
        'python',
        '-m',
        'tools.patchkit.pk_devreload',
        'emulator',
        '--device',
        device,
        '--store',
        store.join(','),
        '--owned-run-dir',
        runDir,
        '--out',
        path.join(runDir, 'preview'),
        '--keys',
        '[]',
      ],
      { cwd: root, detached: true, stdio: 'pipe' },
    );
    const ready = Promise.withResolvers<void>();
    const done = Promise.withResolvers<string | undefined>();
    let diagnostic = '';
    const lines = createInterface({ input: child.stdout });
    lines.on('line', (line) => {
      if (line === READY) ready.resolve();
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      diagnostic = (diagnostic + chunk).slice(-4000);
    });
    child.stdin.on('error', () => {});
    child.once('error', (error) => done.resolve(error.message));
    let killed = false;
    const stopGroup = () => {
      if (killed || child.pid === undefined) return;
      killed = true;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill('SIGKILL');
      }
    };
    child.once('close', (code, reason) => {
      if (code !== 0) stopGroup();
      done.resolve(code === 0 ? undefined : `exit ${reason ?? code}`);
    });
    const failure = (message: string) =>
      new Error(`Target fixture ${device} ${phase}: ${message}${diagnostic.trim() ? `\n${diagnostic.trim()}` : ''}`);

    const startup = AbortSignal.any([AbortSignal.timeout(STARTUP_MS), ...(signal ? [signal] : [])]);
    startup.addEventListener('abort', stopGroup, { once: true });
    let client: Client | undefined;
    let completed = false;
    try {
      try {
        signal?.throwIfAborted();
        await Promise.race([
          ready.promise,
          done.promise.then((reason) => {
            signal?.throwIfAborted();
            if (startup.aborted) throw failure(`boot did not become ready within ${STARTUP_MS / 60_000} minutes`);
            throw failure(reason ?? 'launcher exited before boot');
          }),
        ]);
      } finally {
        startup.removeEventListener('abort', stopGroup);
      }

      signal?.throwIfAborted();
      const socket = readSocket(runDir);
      if (!socket) throw failure('launcher started without a control socket');
      const connecting = new AbortController();
      const timeout = setTimeout(() => connecting.abort(failure('control connection timed out')), CONNECT_MS);
      try {
        client = await connect(socket, {
          signal: signal ? AbortSignal.any([connecting.signal, signal]) : connecting.signal,
        });
        await client.call('run.mode', { mode: 'free' });
      } finally {
        clearTimeout(timeout);
      }
      const call = client.call.bind(client);
      const clock = emulatedClock(() => call('status'));
      const session = new DkSession(new EmuUsbTransport(call), {
        timeoutMs: 60_000,
        clock,
        emulatedProbe: emulatedProbe(clock),
      });
      signal?.throwIfAborted();
      const result = await run({ runDir, phase, client, session });
      completed = true;
      return result;
    } finally {
      client?.close();
      child.stdin.end();
      const timeout = setTimeout(stopGroup, STOP_MS);
      const reason = await done.promise;
      clearTimeout(timeout);
      if (completed && reason) throw failure(`launcher failed to stop (${reason})`);
    }
  } finally {
    await rm(runDir, { recursive: true, force: true });
  }
}
