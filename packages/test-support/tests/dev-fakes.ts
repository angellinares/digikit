import type { DevEmu, DevReloadReport, ModuleChannel } from '../src/dev/emu.ts';
import type { Clock } from '../src/emulated-clock.ts';

/** A clock that moves only when something pauses on it. */
export function fakeClock(): Clock & { at: number } {
  const clock = {
    at: 0,
    now: async () => clock.at,
    pause: async (ms: number) => {
      clock.at += ms;
    },
    describe: async () => 'fake',
  };
  return clock as Clock & { at: number };
}

export interface FakeEmu extends DevEmu {
  calls: string[];
  /** The next replies of `dev.reload` (the last one repeats); an Error is thrown. */
  reloads: (DevReloadReport | Error)[];
  /** What `modules.reload` answers. */
  moduleResult:
    | { reloaded?: string[]; refused?: { path: string; result: number }[]; failed?: { path: string; result: number }[] }
    | undefined;
  frames: Uint8Array[];
  stackNow: { view: number; vptr: number; opaque: number }[];
}

/** A running emulator that records what the loop asks of it. */
export function fakeEmu(over: { dsp?: 'zero' | 'sharc'; status?: { dsp?: string; audio?: unknown } } = {}): FakeEmu {
  const dsp = over.dsp ?? 'zero';
  const calls: string[] = [];
  const clock = fakeClock();
  let reloadAt = 0;
  const emu: FakeEmu = {
    calls,
    reloads: [{ path: 'none' }],
    moduleResult: undefined,
    frames: [new Uint8Array(1024)],
    stackNow: [{ view: 1, vptr: 2, opaque: 1 }],
    device: 'dn2',
    dsp,
    runDir: '/run',
    clock,
    status: async () => over.status ?? { dsp, audio: dsp === 'sharc' ? {} : null },
    stack: async () => emu.stackNow,
    frame: async () => emu.frames[Math.min((clock.at / 60) | 0, emu.frames.length - 1)]!,
    ui: {
      tap: async (key, o) => {
        calls.push(
          `tap ${String(key)}${o.held !== undefined ? ` held ${String(o.held)}` : ''} until ${Object.keys(o.until)[0]}`,
        );
      },
      turn: async (enc, by, o) => {
        calls.push(`turn ${String(enc)} ${by} until ${Object.keys(o.until)[0]}`);
      },
      wait: async (until) => {
        calls.push(`wait ${JSON.stringify(until)}`);
      },
    },
    waitEvent: async (kind, within) => {
      calls.push(`event ${kind} ${within}`);
    },
    async devReload() {
      calls.push('dev.reload');
      const next = emu.reloads[Math.min(reloadAt++, emu.reloads.length - 1)]!;
      if (next instanceof Error) throw next;
      return next;
    },
    modules: {
      put: async (path, bytes) => {
        calls.push(`put ${path} ${bytes.length}`);
      },
      reload: async (paths) => {
        calls.push(`reload ${paths.join(',')}`);
        return { reloaded: paths, refused: [], failed: [], ...emu.moduleResult };
      },
    } satisfies ModuleChannel,
    detach: async () => {
      calls.push('detach');
    },
    stop: async () => {
      calls.push('stop');
    },
  };
  return emu;
}
