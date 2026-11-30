// What the Memory panel reads: CAPACITY and MODULES of the device behind a session, and the local library (transfer-backend.ts: the built modules
// of the library folder, with their needs from patchkit.wasm). The page speaks the protocol itself over the session of target.ts; no process is
// started. The preview replaces this module (preview/memory-backend.mock.ts).
import { DkError, hasCap, type DkSession } from '@digi/dk-session';
import { buildBars, memoryWarning, type Bar, type KnownModule } from './memory-core';
import { latestDeviceHealth } from './device-health';
import type { LibraryModule } from '@digi/workbench-core/modules/dktransfer.ts';

export interface MemoryReading {
  /** The device the session talks to: the INFO port name (`<id>-<version>`). */
  port: string;
  bars: Bar[];
  /** How many modules the runtime has loaded. */
  loaded: number;
  /** What is wrong with the device's memory according to its newest HEALTH log entry (`memoryWarning`), or null. */
  warning: string | null;
}

/** Read the device: CAPACITY, MODULES, and the library for what each loaded module takes. A library that cannot be read leaves every module "other". */
export async function readMemory(
  s: DkSession,
  loadLibrary: (device: string) => Promise<LibraryModule[]>,
): Promise<MemoryReading> {
  const info = await s.info();
  if (!hasCap(info, 'CAPACITY'))
    throw new DkError({
      error: 'this runtime does not report its memory (no CAPACITY); update the runtime',
      kind: 'request',
    });
  const caps = await s.capacity();
  const loaded = hasCap(info, 'MODULES') ? (await s.modules()).map((m) => m.name) : [];
  let known: KnownModule[] = [];
  if (loaded.length)
    try {
      known = (await loadLibrary(info.port)).map((m) => ({
        name: m.name,
        label: m.label,
        group: m.group,
        needs: m.needs,
      }));
    } catch {
      // no library folder or no needs reader: the figures stay, the modules are not told apart
    }
  // the health flags are the runtime's own verdict on its memory: the newest HEALTH entry of the log (a runtime without the log has none)
  const health = hasCap(info, 'LOG') ? await latestDeviceHealth(s).catch(() => undefined) : undefined;
  return {
    port: info.port,
    bars: buildBars(caps, loaded, known),
    loaded: loaded.length,
    warning: memoryWarning(health?.flags ?? null),
  };
}
