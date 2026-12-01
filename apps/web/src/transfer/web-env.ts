// The site's side of the Transfer pane (env.ts): the modules the site ships and the .dkm files the user adds (web-library.ts), the Web MIDI ports
// as targets (no emulator), patchkit.wasm from the site, and a console log. `createWebTransferApp` builds the site's app; `startWebTransfer` asks
// for MIDI access and picks the first target.
// Every URL goes through BASE_URL (GitHub Pages serves the site under a sub-path).
import { DkSession } from '@digi/dk-session';
import type { DkTransport } from '@digi/dk-session';
import type { KeyValue } from '@digi/workbench-core/storage.ts';
import { localStorageKeyValue } from '@digi/workbench-core/storage.ts';
import { deviceNameOf, deviceOfPort } from '@digi/workbench-core/data/device-profiles.ts';
import { siteDevices } from '../firmware/site-policy';
import { createTransferApp, type TransferApp } from '@digi/workbench-core/transfer/app.ts';
import type { TransferEnv } from '@digi/workbench-core/transfer/env.ts';
import { createSessionHub } from '@digi/workbench-core/transfer/session-core.ts';
import type { Target } from '@digi/workbench-core/transfer/target.ts';
import { fetchWasmSource } from '@digi/workbench-core/wasm-source.ts';
import { MODULE_FILES } from '@digi/workbench-core/transfer/module-files.generated.ts';
import { DkNeeds } from '@digi/workbench-core/modules/dkneeds.ts';
import { wasmModuleCompilerIfAvailable } from '@digi/workbench-core/library/wasm/wasm-compiler.ts';
import { browserWorkers } from '../browser-workers';
import { createWebLibrary } from './web-library';
import {
  WebMidiTransport,
  listPorts,
  requestAccess,
  type MidiAccessLike,
  type MidiInputLike,
  type MidiOutputLike,
} from '../modules/webmidi';
import { WebUsbBulkLink, webUsbAvailable, webUsbOpener } from '../modules/webusb-bulk';
import './transfer-site.css';

const BASE = import.meta.env.BASE_URL.replace(/\/?$/, '/');

const fetchOk = async (url: string): Promise<Response> => {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: ${r.status} ${r.statusText}`.trim());
  return r;
};

export { deviceNameOf };

/** A port that has a device of ours on it. */
export const isElektronPort = (name: string): boolean => deviceOfPort(name) !== undefined;

/** The names of the ports that have both an input and an output (a device is talked to both ways). */
export function usablePorts(access: MidiAccessLike): string[] {
  const { inputs, outputs } = listPorts(access);
  const ins = new Set(inputs.filter((p) => p.state !== 'disconnected').map((p) => p.name ?? p.id));
  return outputs.filter((p) => p.state !== 'disconnected' && ins.has(p.name ?? p.id)).map((p) => p.name ?? p.id);
}

/** The target to start on: the saved port when it is there, else the first Elektron port, else none. */
export function firstTarget(ports: string[], current: Target): Target {
  if (current.kind === 'midi' && ports.includes(current.port)) return current;
  const first = ports.find(isElektronPort);
  return first ? { kind: 'midi', port: first } : { kind: 'none' };
}

/**
 * The site's Transfer environment. `app` is the app that will own it (the environment's ports and transports call its target and connection);
 * it is a function because the app is built from the environment.
 */
export function createWebEnv(app: () => TransferApp): { env: TransferEnv; usablePorts: () => Promise<string[]> } {
  let accessPromise: Promise<MidiAccessLike> | undefined;
  /** The Web MIDI access, asked for once; a failure is asked again at the next call. */
  function access(): Promise<MidiAccessLike> {
    accessPromise ??= requestAccess().catch((e) => {
      accessPromise = undefined;
      throw e;
    });
    return accessPromise;
  }

  const wasm = fetchWasmSource(BASE);

  const { library, source } = createWebLibrary(
    {
      bytes: async (path) => new Uint8Array(await (await fetchOk(`${BASE}modules/${path}`)).arrayBuffer()),
      text: async (path) => (await fetchOk(`${BASE}modules/${path}`)).text(),
    },
    {
      // a `.dkmod` is read by patchkit.wasm and compiled by the WebAssembly toolchain, where the site has it
      async load() {
        const compiler = await wasmModuleCompilerIfAvailable({ workers: browserWorkers(), wasm });
        if (!compiler) return undefined;
        const needs = await DkNeeds.create(await wasm.bytes('patchkit.wasm'));
        return { dkmod: { read: (bytes) => needs.dkmod(bytes) }, compiler: async () => compiler };
      },
    },
  );

  const webEnv: TransferEnv = {
    library,
    source,
    moduleFiles: (id) => MODULE_FILES[id],
    wasm,
    deviceName: async (device) => deviceNameOf(device),
    libraryDevices: [...siteDevices()],
    // only where the browser has WebUSB; devices the user already allowed are used, `requestAccess` (from a click) asks for another
    ...(webUsbAvailable() ? { bulk: { ...webUsbOpener(), requestAccess: () => WebUsbBulkLink.requestAccess() } } : {}),
    targets: {
      emulator: false,
      async ports() {
        const a = await access();
        const names = usablePorts(a);
        // a device that was plugged in after the page opened: use it when there is no target yet
        if (app().target.target().kind === 'none') {
          const next = firstTarget(names, { kind: 'none' });
          if (next.kind === 'midi')
            void app()
              .target.selectTarget(next)
              .catch(() => {});
        }
        return names;
      },
      async whyNone() {
        // asks again: the user may have allowed MIDI, or plugged the device in, since the page opened
        const names = await access().then(usablePorts);
        return names.length
          ? 'Pick a MIDI port under Target.'
          : 'No MIDI port. Connect the device by USB, set its USB mode to MIDI, then pick it under Target.';
      },
      async open(t: Target): Promise<DkTransport> {
        if (t.kind !== 'midi') throw new Error('No MIDI port.');
        const a = await access();
        const { inputs, outputs } = listPorts(a);
        const input: MidiInputLike | undefined = inputs.find((p) => (p.name ?? p.id) === t.port);
        const output: MidiOutputLike | undefined = outputs.find((p) => (p.name ?? p.id) === t.port);
        if (!input || !output)
          throw new Error(`The MIDI port "${t.port}" is not there. Connect the device and pick the port again.`);
        return WebMidiTransport.open(input, output, a, (e) => {
          app().connection.noteConnection({ type: 'closed', reason: e.message });
        });
      },
    },
    logJob(line) {
      (line.level === 'error' ? console.warn : console.info)(`[transfer] ${line.text}`);
    },
    logRun(run) {
      const head = `${run.what} on ${run.target}`;
      if (run.error) console.warn(`[transfer] ${head}: ${run.cancelled ? 'cancelled' : run.error}`);
      else console.info(`[transfer] ${head}${run.message ? `: ${run.message}` : ''}`, ...run.lines);
    },
  };
  return { env: webEnv, usablePorts: () => access().then(usablePorts) };
}

/** The site's app: the web environment over the browser's storage and one DkSession per MIDI port. */
export interface WebTransfer {
  app: TransferApp;
  /**
   * Ask for MIDI access and start on the first device port. Throws the reason (no Web MIDI in this browser, no SysEx permission); the page shows it
   * and the target stays on none. Called again by the page's retry button.
   */
  start(): Promise<void>;
}

export function createWebTransferApp(storage: KeyValue = localStorageKeyValue()): WebTransfer {
  let app!: TransferApp;
  const web = createWebEnv(() => app);
  app = createTransferApp(web.env, {
    storage,
    sessions: createSessionHub((transport, opts) => new DkSession(transport, { timeoutMs: 6000, ...opts })),
  });
  return {
    app,
    async start() {
      let names: string[];
      try {
        names = await web.usablePorts();
      } catch (e) {
        app.target.startOn({ kind: 'none' });
        throw e;
      }
      app.target.startOn(firstTarget(names, app.target.target()));
    },
  };
}
