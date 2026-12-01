import fs from 'node:fs';
import path from 'node:path';
import { connect, readSocket } from '@digi/control-client';
import { tryLock } from '../emulator/run-claim.ts';
import type { PlanDigest } from './card.ts';
import { waitGone } from './emu.ts';
import { keptRunDirs, type DevRequest } from './request.ts';

/**
 * A daemon that no request has reached for this long quits by itself (`digi-emud --idle-exit`): a kept daemon does not outlive its use. A new call after
 * that boots again, from the shared snapshot store.
 */
export const IDLE_EXIT_SECONDS = 1200;

/** What a kept daemon runs, written beside it after each call. */
export interface DevState {
  /** The module files that run now (by store path, with the hash of their bytes), the services and the selection of the card the daemon booted or reloaded to. */
  running: PlanDigest;
  /** What the card of the daemon holds (live updates write modules to it). */
  card: PlanDigest;
  /** What ran when the daemon's baseline booted: the state a byte swap goes back to. */
  bootRunning: PlanDigest;
}

const stateFile = (runDir: string) => path.join(runDir, 'dev-state.json');

export function readState(runDir: string): DevState | undefined {
  try {
    const s = JSON.parse(fs.readFileSync(stateFile(runDir), 'utf8')) as Partial<DevState>;
    return s.running && s.card && s.bootRunning ? (s as DevState) : undefined;
  } catch {
    return undefined;
  }
}

export function writeState(runDir: string, state: DevState): void {
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(stateFile(runDir), JSON.stringify(state));
}

export const stateOfBoot = (digest: PlanDigest): DevState => ({ running: digest, card: digest, bootRunning: digest });

/** Whether a daemon answers in RUNDIR. */
export async function answers(runDir: string): Promise<boolean> {
  const socket = readSocket(runDir);
  if (!socket) return false;
  try {
    const client = await connect(socket);
    try {
      await client.status();
      return true;
    } finally {
      client.close();
    }
  } catch {
    return false;
  }
}

/** Serialize the calls on one run directory: wait for the holder (at most LIMITMS) and give the lock back with the returned function. */
export async function lockRunDir(runDir: string, onWait: () => void, limitMs = 300_000): Promise<() => void> {
  fs.mkdirSync(runDir, { recursive: true });
  const lock = path.join(runDir, 'launcher.lock');
  const deadline = Date.now() + limitMs;
  let waited = false;
  while (!tryLock(lock)) {
    if (!waited) onWait();
    waited = true;
    if (Date.now() > deadline) throw new Error(`another dk:dev call did not finish in ${runDir} within ${limitMs} ms`);
    await new Promise((r) => setTimeout(r, 100)); // wall-time: another process holds the lock; it has no event to wait on
  }
  return () => {
    if (fs.existsSync(lock) && fs.readFileSync(lock, 'utf8') === String(process.pid)) fs.rmSync(lock, { force: true });
  };
}

/** How the daemons of a request are reached; the tests give fakes. */
export interface KeptIo {
  /** The folder of the run directories (default `devRunsRoot()`). */
  readonly root?: string;
  /** Whether a daemon answers in RUNDIR. */
  answers(runDir: string): Promise<boolean>;
  /** End the daemon in RUNDIR and wait for its process to go. */
  quit(runDir: string): Promise<void>;
}

/**
 * End every kept daemon of the request, whatever its binary key and mode (all of them belong to this checkout). Returns the run directories whose daemon was
 * stopped, so that the caller can say "no daemon" when it is empty.
 */
export async function stopKept(request: DevRequest, io: KeptIo, root: string | undefined = io.root): Promise<string[]> {
  const stopped: string[] = [];
  for (const dir of keptRunDirs(request, root)) {
    if (!(await io.answers(dir))) continue;
    await io.quit(dir);
    stopped.push(dir);
  }
  return stopped;
}

/** The bound on the quit call and on the wait for the process to go. */
export const QUIT_TIMEOUT_MS = 5000;

/** What `quitDaemon` touches, so the tests give fakes. */
export interface QuitDeps {
  /** The discovery record of the run directory (`current.json`), or undefined when unreadable. */
  discovery(runDir: string): { pid?: unknown; socket?: unknown } | undefined;
  /** Send `quit` over SOCKET, giving up after LIMITMS (rejects on timeout). */
  send(socket: string, limitMs: number): Promise<void>;
  /** Resolves when the process is gone; rejects after LIMITMS. */
  gone(pid: number, limitMs: number): Promise<void>;
  /** The pid of this process (never a daemon). */
  self: number;
}

const realQuit: QuitDeps = {
  discovery(runDir) {
    try {
      return JSON.parse(fs.readFileSync(path.join(runDir, 'current.json'), 'utf8')) as {
        pid?: unknown;
        socket?: unknown;
      };
    } catch {
      return undefined;
    }
  },
  async send(socket, limitMs) {
    const client = await connect(socket, { signal: AbortSignal.timeout(limitMs) });
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        client.quit().catch(() => undefined), // the daemon may close the socket before it answers
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`no answer to quit within ${limitMs} ms`)), limitMs); // wall-time: bound on a socket that stays silent
        }),
      ]);
    } finally {
      clearTimeout(timer);
      client.close();
    }
  },
  gone: waitGone,
  self: process.pid,
};

/**
 * The real `quit`: ask the daemon in RUNDIR to quit and wait for its pid to go. The discovery record must name this directory's own daemon (its pid, and its
 * socket: `<pid>.sock` beside it, or `digi-<pid>.sock` in the temporary folder where the daemon puts a socket whose path would be too long) or nothing is sent. A daemon that does not answer or does not exit in time is reported and left running: it is never killed
 * and never replaced.
 */
export async function quitDaemon(runDir: string, deps: QuitDeps = realQuit): Promise<void> {
  const info = deps.discovery(runDir);
  if (!info) return;
  const { pid, socket } = info;
  if (
    typeof pid !== 'number' ||
    !Number.isInteger(pid) ||
    pid <= 0 ||
    pid === deps.self ||
    typeof socket !== 'string' ||
    (socket !== path.join(runDir, `${pid}.sock`) && path.basename(socket) !== `digi-${pid}.sock`)
  )
    throw new Error(
      `cannot identify the daemon in ${runDir}: its discovery record does not name its own pid and socket`,
    );
  try {
    await deps.send(socket, QUIT_TIMEOUT_MS);
  } catch (error) {
    throw new Error(
      `could not stop the daemon (pid ${pid}) in ${runDir}: ${(error as Error).message}; it was left running`,
    );
  }
  try {
    await deps.gone(pid, QUIT_TIMEOUT_MS);
  } catch {
    throw new Error(
      `the daemon (pid ${pid}) in ${runDir} did not stop within ${QUIT_TIMEOUT_MS} ms; it was left running`,
    );
  }
}
