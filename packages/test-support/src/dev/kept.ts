import fs from 'node:fs';
import path from 'node:path';
import { connect, readSocket } from '@digi/control-client';
import { tryLock } from '../emulator/run-claim.ts';
import type { PlanDigest } from './card.ts';
import { daemonPid, waitGone } from './emu.ts';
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

/** The real `quit`: ask the daemon in RUNDIR to quit and wait for its pid to go. */
export async function quitDaemon(runDir: string): Promise<void> {
  const pid = daemonPid(runDir);
  const socket = readSocket(runDir);
  if (!socket) return;
  const client = await connect(socket);
  try {
    await client.quit();
  } catch {
    /* the daemon may close the socket before it answers */
  } finally {
    client.close();
  }
  if (pid !== undefined) await waitGone(pid);
}
