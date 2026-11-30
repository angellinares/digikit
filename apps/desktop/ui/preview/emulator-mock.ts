// A controller snapshot for the real native runtime and the live faceplate.
import { deviceProfiles } from '@digi/workbench-core/data/device-profiles.ts';
import type { ControllerStatus, RuntimeSnapshot } from '@digi/workbench-core/runtime/runtime.ts';
import { previewBootFile, previewEmulatorDevice } from './card-mock';
import { createPreviewScreen } from './preview-screen';

/** `seed`: every figure is a fixed function of the request, so a screenshot is the same on every run. */
const seeded = new URLSearchParams(location.search).has('seed');

function previewLoad(seconds: number, dspEnabled: boolean): NonNullable<ControllerStatus['load']> {
  const cf = 32 + 6 * Math.sin(seconds / 4);
  const dsp = 48 + 9 * Math.sin(seconds / 7);
  return {
    window_s: 1,
    cf: { model_pct: cf, real_pct: cf, real_high_pct: cf + 4 },
    dsp: dspEnabled
      ? { busy_per_block: 18_000, model_pct: dsp, real_pct: dsp, real_high_pct: dsp + 6, peak_pct: 63 }
      : null,
  };
}

/** `perfHistory=60`: a minute of readings that continue previewLoad's curves, one a second up to now. */
export function previewUtilizationSeed(now: number, seconds: number) {
  return Array.from({ length: Math.max(0, Math.round(seconds)) }, (_, i) => {
    const back = seconds - i;
    const load = previewLoad(seeded ? 30 + i : 60 - back + 30 + 3 * Math.sin(back), true);
    return { at: now - back * 1000, cf: load.cf.real_pct, dsp: load.dsp!.real_pct };
  });
}

export function previewEmulator(query: URLSearchParams) {
  const bootFile = previewBootFile(query);
  const device = previewEmulatorDevice(query);
  const release = deviceProfiles[device]?.firmware.at(-1);
  const name = query.has('boot') ? bootFile : (release?.filename ?? device);
  const pending = query.get('page') === 'run' || query.get('boot') === 'loading';
  const failed = query.get('boot') === 'failed';
  let loaded = !pending && !failed && query.get('boot') !== 'empty';
  let startedAt = performance.now();
  let audioReads = 0;
  let patched = true;
  let dsp = true;
  const screen = createPreviewScreen(device);
  let sentRevision = 0;
  const snapshot = async (includeFrame = true): Promise<RuntimeSnapshot> => {
    const revision = screen.revision();
    const changed = sentRevision !== revision;
    sentRevision = revision;
    return {
      polled: true,
      ...(includeFrame || changed ? { frame: await screen.read() } : {}),
      status: {
        device,
        version: release?.version ?? '',
        icount: 100000,
        pc: 0,
        ready: true,
        phase: 'running',
        error: null,
        frame_revision: revision,
        frame_source: 'screen',
        main_ui_reached: true,
        filesystem_verified: true,
        input_ready: true,
        input_pending: 0,
        input_irqs: 0,
      },
    };
  };
  return {
    screen,
    source: { name, path: name, device },
    isLoaded: () => loaded,
    hasRuntime: () => loaded && patched,
    status: () => ({
      firmware: loaded ? { runtime: patched ? { patched: true, set: 'core/rows' } : null } : null,
      dsp_enabled: dsp,
      load: loaded ? previewLoad(seeded ? 90 : (performance.now() - startedAt) / 1000, dsp) : null,
    }),
    /** `emu_audio_status` while the firmware runs: produced audio and wall time advance together (1.00x). */
    audioStatus: () => {
      if (!loaded) return null;
      // seeded: the first reading is 20 s behind the later ones, so the speed reads exactly 1.00x and the totals stay put
      const seconds = seeded ? (audioReads++ === 0 ? 100 : 120) : 30 + (performance.now() - startedAt) / 1000;
      return {
        sink_connected: true,
        playback_requested: true,
        flow_started: true,
        source_audio_seconds: seconds,
        session_wall_seconds: seconds,
        output_device: 'MacBook Pro Speakers',
        device_error: null,
        halted: null,
        dsp_tiers: {
          worker_cpu_s: seconds * 0.42,
          audio_s: seconds,
          dsp_cpu_per_audio_s: 0.42,
          instructions: Math.round(seconds * 6e7),
          interpreter: 0,
          fast_tier: 0,
          aot_block: Math.round(seconds * 6e7),
        },
        sink: {
          stream_started: true,
          source_received_frames: Math.round(seconds * 48000),
          queued_device_frames: 2400,
          underrun_events: 0,
          error: null,
        },
      };
    },
    launch: pending || failed ? { syx: name } : { loaded },
    startup() {
      if (!loaded) throw new Error('No startup firmware selected');
      return snapshot();
    },
    snapshot,
    async load(runtime: boolean, enableDsp: boolean) {
      if (failed) throw new Error('the emulator did not answer within 120 s');
      if (pending) await new Promise<void>(() => {});
      startedAt = performance.now();
      loaded = true;
      patched = runtime;
      dsp = enableDsp;
    },
  };
}
