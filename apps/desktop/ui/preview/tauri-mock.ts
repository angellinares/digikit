// The native command boundary of the browser preview. Desktop components call the same TauriHost as in the app.
import { previewHome } from './preview-home';
import { previewEmulator } from './emulator-mock';
import { cardCall, pickFolder, reloadCard } from './card-mock';
import type { RuntimeSnapshot } from '@digi/workbench-core/runtime/runtime.ts';
import dkprofUrl from '../../../web/public/dkprof.wasm?url';
import sampleUrl from '../../../web/public/dksample.wasm?url';
import * as firmware from './firmware-mock';
import { sim } from './sim';
import { previewSymbolImage } from './symbols-mock';

const query = new URLSearchParams(location.search);
// `seed`: a fixed clock, so time-relative views (the utilization window) are the same on every run
if (query.has('seed')) Date.now = () => 1_800_000_000_000;
export const emulator = previewEmulator(query);
export const isTauri = (): boolean => true;
export const convertFileSrc = (path: string): string => path;
/** The progress channel of a streaming command; nothing in the preview posts to it. */
export class Channel<T> {
  onmessage: (message: T) => void;
  constructor(onmessage: (message: T) => void = () => {}) {
    this.onmessage = onmessage;
  }
}

const remotePort = 'Elektron Digitone II';
const symbols = isTauri() && new URLSearchParams(location.search).has('symbols');
const symbolsSnapshot: RuntimeSnapshot = {
  polled: true,
  status: {
    device: previewSymbolImage.device,
    version: previewSymbolImage.firmware,
    icount: 0,
    pc: 0,
    ready: true,
    phase: 'ready',
    error: null,
    frame_revision: 0,
    frame_source: null,
    main_ui_reached: true,
    filesystem_verified: true,
    input_ready: true,
    input_pending: 0,
    input_irqs: 0,
  },
};

export async function invoke<T>(cmd: string, args?: any, _options?: { headers?: Record<string, string> }): Promise<T> {
  switch (cmd) {
    case 'emu_launch':
      return (symbols ? { loaded: true } : emulator.launch) as T;
    case 'emu_startup':
      return (symbols ? symbolsSnapshot : await emulator.startup()) as T;
    case 'emu_step':
      return (symbols ? symbolsSnapshot : await emulator.snapshot(false)) as T;
    case 'emu_tap':
      emulator.screen.key(args.code, true);
      emulator.screen.key(args.code, false);
      return (symbols ? symbolsSnapshot : await emulator.snapshot()) as T;
    case 'emu_audio_status':
      return emulator.audioStatus() as T;
    case 'emu_stop':
      return undefined as T;
    case 'emu_pick_syx':
      return emulator.source.path as T;
    case 'emu_set_source':
      return emulator.source as T;
    case 'emu_source_info':
      return (emulator.isLoaded() ? emulator.source : null) as T;
    case 'emu_build_info':
      return {} as T;
    case 'local_pick_folder':
      return (await pickFolder()) as T;
    case 'card_open_folder':
    case 'app_open_repository':
    case 'app_set_icon':
      return undefined as T;
    case 'remote_audio_inputs':
      return [{ id: 'audio-input', name: remotePort }] as T;
    case 'remote_audio_start':
      return 'Preview headphones' as T;
    case 'remote_audio_status':
      return null as T;
    case 'remote_audio_stop':
      return undefined as T;
    case 'midi_ports':
      return firmware.midi.ports() as T;
    case 'midi_open':
      firmware.midi.open(String(args?.name));
      return undefined as T;
    case 'midi_close':
      firmware.midi.close();
      return undefined as T;
    case 'midi_cancel':
      firmware.midi.cancel();
      return undefined as T;
    case 'midi_send':
      firmware.midi.send(args as Uint8Array);
      return undefined as T;
    case 'midi_recv':
      return (await firmware.midi.recv(Number(args?.timeoutMs))) as T;
    case 'bulk_list':
      return [] as T;
    case 'imported_folder':
      return { path: '', custom: false } as T;
    case 'imported_scan':
      return [] as T;
    case 'app_edition':
      return { listsRepoModules: false } as T;
    case 'dkprof_wasm':
      return (await (await fetch(dkprofUrl)).arrayBuffer()) as T;
    case 'sample_wasm':
      return (await (await fetch(sampleUrl)).arrayBuffer()) as T;
    case 'patchkit_wasm':
      return (await firmware.patchkitWasm()) as T;
    case 'firmware_prepare':
      return (await firmware.prepare(
        args as Uint8Array,
        _options?.headers?.['x-restore'] === '1',
        _options?.headers?.['x-set'] ?? '',
      )) as T;
    case 'firmware_save':
      return firmware.save(
        decodeURIComponent(_options?.headers?.['x-name'] ?? 'firmware.syx'),
        args as Uint8Array,
      ) as T;
    case 'log_save': {
      // the Save button of the Log drawer: keep the text where a script can read it, answer with a path
      const name = decodeURIComponent(_options?.headers?.['x-name'] ?? 'log.log');
      (window as unknown as { __saved: { name: string; text: string }[] }).__saved ??= [];
      (window as unknown as { __saved: { name: string; text: string }[] }).__saved.push({
        name,
        text: new TextDecoder().decode(args as Uint8Array),
      });
      return `${previewHome}/Downloads/${name}` as T;
    }
    case 'emu_call': {
      const method = String(args?.method);
      if (symbols && method === 'runtime.maps') {
        const { device, firmware, sha256 } = previewSymbolImage;
        return {
          image_sha256: sha256,
          matches: true,
          ship: JSON.stringify({
            format: 'dk-addrmap',
            version: 1,
            kind: 'ship',
            key: { device, firmware, image_sha256: sha256 },
            entries: [],
          }),
          symbols: {},
        } as T;
      }
      if (method === 'input.button') return emulator.screen.key(args.params.code, args.params.down) as T;
      if (method === 'input.turn') return emulator.screen.turn(args.params.encoder, args.params.detents) as T;
      if (method === 'firmware.load') return (await emulator.load(!!args.params.runtime, !!args.params.dsp)) as T;
      if (method === 'restart') return (await reloadCard()) as T;
      if (method === 'status')
        return {
          mode: sim.paused ? 'paused' : 'running',
          ...emulator.status(),
        } as T;
      if (method.startsWith('card.'))
        return (await cardCall(method, (args?.params as Record<string, unknown>) ?? {})) as T;
      if (method === 'midi.usb.in') {
        const text = String(args?.params?.bytes ?? '');
        const bytes = Uint8Array.from(text.match(/../g) ?? [], (h) => parseInt(h, 16));
        if (bytes.length) firmware.midi.usbIn(emulator.source.device, bytes);
        return { queued: bytes.length } as T;
      }
      if (method === 'midi.usb.out') return { hex: firmware.midi.usbOut() } as T;
      return {} as T;
    }
    case 'session_set_actions_enabled':
      return undefined as T; // the native Session menu; the preview has none
    default:
      throw new Error(`preview: no mock for the Tauri command ${cmd}`);
  }
}
