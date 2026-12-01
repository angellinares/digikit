// The real Host: the only module that imports Tauri's `invoke` (a lint rule keeps it so). Bytes go as the raw request body with the
// small arguments in headers, as the Rust commands take them (`tauri::ipc::Request`); the names and arguments follow the Rust signatures.
import { Channel, invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { SaveResult } from '@digi/module-ui';
import { createSaveFiles } from './save-files';
import { createFirmwareSymbols } from '../firmware-symbols';
import { localStorageKeyValue } from '@digi/workbench-core/storage.ts';
import type { DspQualityProgress } from '@digi/workbench-core/host/dsp-quality.ts';
import { takeCheckRequest, type CheckTakes } from '@digi/workbench-core/host/target-fixture.ts';
import type { EmuRpc, Host, SymbolImageMap, SymbolRelease } from '@digi/workbench-core/host/host.ts';

const timeout = (ms: number) => ({ timeoutMs: Math.max(1, Math.round(ms)) });

export function createTauriHost(): Host {
  const rpc: EmuRpc = {
    call: <T>(method: string, params: Record<string, unknown> = {}, session?: number) =>
      invoke<T>('emu_call', { method, params, session: session ?? null }),
  };
  // Commands from a closing drawer and a newly opened one must reach the
  // native observer in issue order, even across component lifetimes.
  let analyzerTail = Promise.resolve();
  function analyzerCall<T>(command: string, args: Record<string, unknown>): Promise<T> {
    const result = analyzerTail.then(() => invoke<T>(command, args));
    analyzerTail = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  // The checks and the takes go as one raw JSON body (the takes base64); the native side evaluates them with no run.
  const checkTakes: CheckTakes = (checks, takes) =>
    invoke('dsp_check_takes', new TextEncoder().encode(JSON.stringify(takeCheckRequest(checks, takes))));
  // Catalog requests stay ordered across tab unmounts so an older request cannot replace the active frame.
  let catalogTail = Promise.resolve();
  let sessionMenuTail = Promise.resolve();
  function setSessionActionsEnabled(enabled: boolean) {
    const result = sessionMenuTail.then(() => invoke<void>('session_set_actions_enabled', { enabled }));
    sessionMenuTail = result.catch(() => {});
    return result;
  }
  function catalogFrame(path: string, sha256: string, entry?: number) {
    const result = catalogTail.then(() => invoke<string>('symbols_catalog_frame', { path, sha256, entry }));
    catalogTail = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  return {
    rpc,
    sessions: {
      onAction: (receive) => listen<string>('workbench-session-action', ({ payload }) => receive(payload)),
      setActionsEnabled: setSessionActionsEnabled,
      pick: (kind, name) => invoke('session_pick', { kind, name }),
      open: (file) => invoke('session_open', { file }),
      create: (input) => invoke('session_create', { input }),
      mount: (root, firmware) => invoke('session_mount', { root, firmware }),
      release: (card) => invoke('session_release', { card }),
      save: (root, card, name) => invoke('session_save', { root, card, name }),
      saveDsp: (root, module, source) => invoke('session_save_dsp', { root, module, source }),
      preserve: (card) => invoke('session_preserve', { card }),
      attach: (root, source) => invoke('session_attach', { root, source }),
      readCapture: (root, path) => invoke('session_read_capture', { root, path }),
      openAttachment: (root, path) => invoke('session_open_attachment', { root, path }),
    },
    symbols: createFirmwareSymbols(localStorageKeyValue(), {
      pick: (kind) => invoke<string | null>('symbols_pick', { kind }),
      read: (kind, path) => invoke<SymbolImageMap[]>('symbols_read', { kind, path }),
      releases: () => invoke<SymbolRelease[]>('symbols_releases'),
      catalogFrame,
      openReview: (path, sha256, entry) => invoke<void>('symbols_open_review', { path, sha256, entry }),
    }),
    analyzer: {
      open: (source) => analyzerCall('analyzer_open', { source }),
      read: (id) => analyzerCall('analyzer_read', { id }),
      close: (id) => analyzerCall('analyzer_close', { id }),
    },
    dspCapture: {
      start: (source) => invoke('dsp_capture_start', { source }),
      finish: (id, cancel) => invoke('dsp_capture_finish', { id, cancel }),
    },
    dspQuality: {
      listModules: () => invoke('dsp_quality_modules'),
      listReports: (module) => invoke('dsp_quality_reports', { module }),
      listTargetScenarios: (module) => invoke('dsp_target_scenarios', { module }),
      checkTakes,
      targetFixture: {
        prepare: (module, device, options) =>
          invoke('dsp_fixture_prepare', { module, device, projectFlow: options?.projectFlow === true }),
        open: (run, phase) => invoke('dsp_fixture_open', { run, phase }),
        rpc: (run, method, params = {}) => invoke('dsp_fixture_rpc', { run, method, params }),
        captureStart: (run) => invoke('dsp_fixture_capture_start', { run }),
        captureFinish: (run, id, cancel) => invoke('dsp_fixture_capture_finish', { run, id, cancel }),
        reserveRun: (module, device) => invoke('dsp_run_reserve', { module, device }),
        publishTake: (run, name, pcm) =>
          invoke('dsp_fixture_publish_take', new Uint8Array(pcm), {
            headers: { 'x-run': run, 'x-name': name, 'x-rate': '48000' },
          }),
        publishReport: (run, json) =>
          invoke('dsp_fixture_publish_report', new TextEncoder().encode(json), { headers: { 'x-run': run } }),
        publishScreen: (run) => invoke('dsp_fixture_publish_screen', { run }),
        close: (run) => invoke('dsp_fixture_close', { run }),
        release: (run) => invoke('dsp_fixture_release', { run }),
        checkTakes,
      },
      run: (module, onProgress) =>
        invoke('dsp_quality_run', { module, progress: new Channel<DspQualityProgress>(onProgress) }),
    },
    fs: {
      pickFolder: ({ start, title }) => invoke('local_pick_folder', { start, title }),
      list: (root, rel) => invoke('local_list', { root, rel }),
      read: (root, rel, head) => invoke('local_read', { root, rel, head }),
      saveLog: (bytes, name, kind = 'log') =>
        invoke('log_save', bytes, { headers: { 'x-name': encodeURIComponent(name), 'x-kind': kind } }),
      saveFiles: createSaveFiles({
        saveWithDialog: (packed) => invoke<SaveResult>('files_save_with_dialog', packed),
      }),
    },
    library: {
      scan: (device) => invoke('lib_scan', { device }),
      read: (device, path) => invoke('lib_read', { device, path }),
      readMaps: (device) => invoke('lib_maps', { device }),
      storeMap: (device, id, json) => invoke('lib_store_map', { device, id, json }),
      manifests: () => invoke('lib_manifests'),
      package: (id) => invoke('lib_package', { id }),
      services: (device) => invoke('lib_services', { device }),
    },
    imported: {
      folder: () => invoke('imported_folder'),
      setFolder: (path) => invoke('imported_set_folder', { path }),
      scan: () => invoke('imported_scan'),
      read: (name) => invoke('imported_read', { name }),
      keep: (name, bytes) => invoke('imported_keep', bytes, { headers: { 'x-name': encodeURIComponent(name) } }),
      remove: (name) => invoke('imported_remove', { name }),
    },
    edition: () => invoke('app_edition'),
    ports: {
      audio: {
        inputs: () => invoke('remote_audio_inputs'),
        start: (input) => invoke('remote_audio_start', { input }),
        stop: () => invoke('remote_audio_stop'),
        status: () => invoke('remote_audio_status'),
      },
      midi: {
        ports: () => invoke('midi_ports'),
        open: (name) => invoke('midi_open', { name }),
        close: () => invoke('midi_close'),
        send: (message) => invoke('midi_send', message),
        recv: (ms) => invoke('midi_recv', timeout(ms)),
        cancel: () => invoke('midi_cancel'),
      },
      bulk: {
        list: () => invoke('bulk_list'),
        open: (id) => invoke('bulk_open', { id }),
        close: () => invoke('bulk_close'),
        send: (frame) => invoke('bulk_send', frame),
        recv: (ms) => invoke('bulk_recv', timeout(ms)),
        cancel: () => invoke('bulk_cancel'),
        openOutOnly: (id) => invoke('bulk_open_out_only', { id }),
        sendOutOnly: (frame) => invoke('bulk_send_out_only', frame),
        closeOutOnly: () => invoke('bulk_close_out_only'),
      },
    },
    firmware: {
      prepare: (stock, { restore, set }) =>
        invoke('firmware_prepare', stock, { headers: { 'x-restore': restore ? '1' : '0', 'x-set': set } }),
      save: (bytes, name) => invoke('firmware_save', bytes, { headers: { 'x-name': encodeURIComponent(name) } }),
      systemPackage: () => invoke('system_package'),
      systemPackagePlan: (input) => invoke('system_package_plan', { ...input }),
      patchkitWasm: () => invoke('patchkit_wasm'),
      dkprofWasm: () => invoke('dkprof_wasm'),
      sampleWasm: () => invoke('sample_wasm'),
      toolchainFile: (name) => invoke('toolchain_file', { name }),
      assetsBuilding: () => invoke('assets_building'),
    },
    emu: {
      setSource: (path) => invoke('emu_set_source', { path }),
      pickSyx: (start) => invoke('emu_pick_syx', { start }),
      sourceInfo: () => invoke('emu_source_info'),
      buildInfo: <T>() => invoke<T>('emu_build_info'),
      launch: () => invoke('emu_launch'),
      inApp: () => isTauri(),
      startup: <T>() => invoke<T>('emu_startup'),
      step: <T>(sessionId: number, budget: number) => invoke<T>('emu_step', { sessionId, budget }),
      tap: <T>(sessionId: number, code: number, hold?: number) => invoke<T>('emu_tap', { sessionId, code, hold }),
      stop: (sessionId) => invoke('emu_stop', { sessionId }),
      audioStatus: <T>(sessionId: number) => invoke<T | null>('emu_audio_status', { sessionId }),
      saveDiagnostics: (name, json) => invoke('emu_save_diagnostics', { name, json }),
      stageSyx: (bytes, name) => invoke('emu_stage_syx', bytes, { headers: { 'x-name': encodeURIComponent(name) } }),
      card: {
        reset: () => invoke('emu_card_reset'),
        stage: (name, bytes) => invoke('emu_card_stage', bytes, { headers: { 'x-name': encodeURIComponent(name) } }),
        load: <T>(name: string | null) => invoke<T>('emu_card_load', { name }),
      },
    },
    shell: {
      openCardFolder: () => invoke('card_open_folder'),
      openRunFolder: (run) => invoke('dsp_run_open_folder', { run }),
      openRepository: () => invoke('app_open_repository'),
      setAppIcon: (png) => invoke('app_set_icon', png),
    },
  };
}
