import fs from 'node:fs';
import path from 'node:path';
import { fileHashHex, type LogKindName } from '@digi/dk-session';
import { reloadModules } from '@digi/workbench-core/modules/dktransfer.ts';
import { emulatorRead, type Device, type Session } from '../index.ts';
import { readViewStack, viewStackFacts, type StackView } from '../boot-window.ts';
import { emulatorDk } from '../rig/waits.ts';
import { withWaitApi } from '../rig/wait-api.ts';
import type { EmulatorDsp } from '../emulator/dsp-mode.ts';
import type { StepEmu } from './steps.ts';
import { retryBusy } from './busy.ts';
import { RpcError } from '@digi/control-client';

/** The report of the daemon's `dev.reload` (docs/CONTROL.md): the runtime's byte swap. */
export interface DevReloadReport {
  path: 'swap' | 'boot' | 'dsp' | 'none';
  reason?: string;
  ms?: number;
  seconds?: number;
  ranges?: number;
  bytes?: number;
  owners?: string[];
  [key: string]: unknown;
}

/** The runtime's own reload of a content module: the file goes on the card, then `RELOAD` unloads and loads the whole module without a boot. */
export interface ModuleChannel {
  /** Write the file to the card (the same bytes are skipped) and verify it. */
  put(path: string, bytes: Uint8Array): Promise<void>;
  /** `RELOAD` of the modules loaded from PATHS: those the runtime refused (the old module still runs) or failed (the module is gone) are listed. */
  reload(paths: string[]): Promise<{
    reloaded: string[];
    refused: { path: string; result: number }[];
    failed: { path: string; result: number }[];
  }>;
}

/** A running emulator as the dev loop uses it. The real one is over a `Session`; the tests give a fake. */
export interface DevEmu extends StepEmu {
  readonly device: Device;
  readonly dsp: EmulatorDsp;
  readonly runDir: string;
  status(): Promise<{ dsp?: string; audio?: unknown; mode?: string; job?: unknown }>;
  /** `dev.reload`: apply the objects on disk to the running runtime (a byte swap when only UI modules changed). */
  devReload(): Promise<DevReloadReport>;
  readonly modules: ModuleChannel;
  /** Let go of the daemon and leave it running. */
  detach(): Promise<void>;
  /** End the daemon and wait for its process to go. */
  stop(): Promise<void>;
}

/** The pid of the daemon of RUNDIR, from its discovery file. */
export function daemonPid(runDir: string): number | undefined {
  try {
    const pid = (JSON.parse(fs.readFileSync(path.join(runDir, 'current.json'), 'utf8')) as { pid?: unknown }).pid;
    return typeof pid === 'number' && Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Resolves when the process PID is gone. A process is no event source, so this polls, bounded by the hang guard. */
export async function waitGone(pid: number, limitMs = 10_000): Promise<void> {
  const deadline = Date.now() + limitMs;
  while (alive(pid)) {
    if (Date.now() > deadline) throw new Error(`daemon ${pid} did not exit within ${limitMs} ms`);
    await new Promise((r) => setTimeout(r, 50)); // wall-time: polling a pid for exit, bounded by the guard above
  }
}

/** A `DevEmu` over a session on a runtime daemon (started or attached). */
export function devEmuOf(session: Session, dsp: EmulatorDsp): DevEmu {
  const device = session.options.device;
  const dk = emulatorDk(session);
  const rt = withWaitApi({ session, dk, close: () => session.detach() });
  const facts = viewStackFacts(device);
  const read = emulatorRead(session);
  // every RPC that a running job refuses waits for the job (never cancels it)
  const idle = <T>(op: () => Promise<T>) => retryBusy(op, { daemon: session.runDir });
  return {
    device,
    dsp,
    runDir: session.runDir,
    clock: rt.clock,
    ui: rt.ui,
    status: () =>
      idle(async () => {
        const status = await session.status();
        if (status.job) throw new RpcError(3, 'a job is running');
        return status;
      }),
    stack: (): Promise<StackView[]> => (facts ? readViewStack(read, facts) : Promise.resolve([])),
    frame: () => session.frameBytes(),
    async waitEvent(kind, withinMs) {
      const events = await rt.listen();
      await events.until(kind as LogKindName, undefined, { withinMs });
    },
    devReload: () => idle(() => session.client.call<DevReloadReport>('dev.reload', { auto_no: true })),
    modules: {
      async put(file, bytes) {
        await idle(() => dk.info());
        await idle(() => dk.put(file, bytes));
        const got = await idle(() => dk.verify(file));
        if (got !== fileHashHex(bytes))
          throw new Error(`${file}: the card did not keep the file (reads back ${got.slice(0, 8)})`);
      },
      reload: (paths) => idle(() => reloadModules(dk, paths)),
    },
    detach: () => session.detach(),
    async stop() {
      const pid = daemonPid(session.runDir);
      await session.close();
      if (pid !== undefined) await waitGone(pid);
    },
  };
}
