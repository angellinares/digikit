// The Host: every Tauri command the desktop UI calls, as typed methods in groups. The UI modules take a `Host` and never import Tauri; the
// real implementation is tauri-host.ts (the only module that calls `invoke`), tests use fake-host.ts. The Rust side is
// apps/desktop/src-tauri/src/main.rs (`generate_handler!`) and its command modules. The shapes here follow the Rust signatures and
// carry no UI types, so the folder can move into a shared package (the browser app would implement the same interface).

import type { SaveFile, SaveResult } from '@digi/module-ui';
import type { SystemPackage } from '../runtime/activate-system-package';
import type { CaptureHost } from '../audition/capture';
import type { DspQualityProgress } from './dsp-quality.ts';
import type { ModuleManifest } from '../library/manifest.ts';

/** The emulator control RPC (`emu_call`): one protocol method of the controller (docs/CONTROL.md). */
export interface EmuRpc {
  /** `session`: the session token of the webview; the controller refuses the call when it is no longer the current one (`firmware.load` and `restart` start the session they carry). */
  call<T>(method: string, params?: Record<string, unknown>, session?: number): Promise<T>;
}

/** A file or folder of a listing of the chosen local folder (`local_list`). */
export interface LocalListing {
  name: string;
  kind: 'file' | 'folder';
  size: number;
}

/** The firmware file the emulator boots (`emu_set_source`, `emu_source_info`). */
export interface EmuSource {
  path: string;
  name: string;
  bytes: number;
  modified_ms: number;
  /** The device short id by the file's content (`setSource` only; null: not a known image). */
  device?: string | null;
}

/** What `emu_launch` says about the launch of the app. */
export interface EmuLaunch {
  syx: string | null;
  card: string | null;
  runtime: boolean | null;
  loaded: boolean;
}

/** What `bulk_list` returns: `out_only` marks the OUT-only interface (USB AUDIO/MIDI mode); `id` is `bus:address`. */
export interface BulkListed {
  id: string;
  name: string;
  out_only: boolean;
}

/** Files and folders on the computer. */
export interface FsHost {
  /** The system's folder dialog; null when the user cancels. */
  pickFolder(options: { start: string | null; title?: string }): Promise<string | null>;
  list(root: string, rel: string): Promise<LocalListing[]>;
  /** The bytes of a file below `root`; `head`: only the first bytes. */
  read(root: string, rel: string, head: number | null): Promise<ArrayBuffer>;
  /** The system's save dialog for a log text; the path, or null when the user cancels. `kind` 'file' saves any file (no type filter), used by the Files page. */
  saveLog(bytes: Uint8Array, name: string, kind?: 'log' | 'profile' | 'file'): Promise<string | null>;
  /**
   * One folder dialog, then each file written into the folder (module pages: `ModuleChannel.saveFiles`). Names are plain file names (`checkSaveFiles`);
   * a file of the same name is overwritten, with no further question after the folder is chosen. Cancelling the dialog writes nothing.
   */
  saveFiles(files: SaveFile[]): Promise<SaveResult>;
}

/** The address map of one built module (docs/ADDRMAP.md): the JSON text beside its `.dkm` (`M.addrmap.json`). */
export interface LibMap {
  /** The module's library path without `.dkm` (`author/name`). */
  id: string;
  json: string;
}

/** The ship map `firmware_prepare` kept for a prepared image, and the addresses of its load-table symbols (docs/ADDRMAP.md "Workbench"). */
export interface ShipRecord {
  /** The id the image reports in INFO after the flash, 16 hex digits. */
  image_id: string;
  /** The ship map as JSON text. */
  ship: string;
  symbols: Record<string, number>;
}

/** What `lib_maps` answers: the ship maps kept for the device's images, and the maps of its built modules. */
export interface LibMaps {
  ships: ShipRecord[];
  modules: LibMap[];
}

/** The library folder of built modules. */
export interface LibraryHost {
  scan(device: string): Promise<{ path: string; size: number }[]>;
  read(device: string, path: string): Promise<ArrayBuffer>;
  /** The repository's run-time modules from their manifests (`lib_manifests`: patchkit's parse under its `REPO_MODULE_ROOTS`); reads no build, packs nothing. */
  manifests(): Promise<ModuleManifest[]>;
  /** The repository module `id` as the bytes of a `.dkmod` (its folder without `build/`, packed in memory), which the module compiler takes like an imported package. */
  package(id: string): Promise<ArrayBuffer>;
  /** Copies the built services (`.dks`) and the port files of the device into its library folder; the files it could not copy. */
  services(device: string): Promise<{ id: string; error: string }[]>;
  /** The address maps of the device: the ship maps of the images `firmware.prepare` made, and the maps of its compiled modules (`storeMap`). */
  readMaps(device: string): Promise<LibMaps>;
  /** Keeps the address map of a module the app compiled (`id` is `author/name`) where `readMaps` finds it, replacing the one of an earlier build of the same module. */
  storeMap(device: string, id: string, json: string): Promise<void>;
}

/** The folder of imported modules and whether the user chose it (`imported_folder`, imported.rs). */
export interface ImportedFolder {
  path: string;
  /** False: the default folder below the app data folder. */
  custom: boolean;
}

/** The `.dkm` and `.dkmod` files the user imported, in one folder on the computer (imported.rs). Names are plain file names. */
export interface ImportedHost {
  folder(): Promise<ImportedFolder>;
  /** Uses the folder `path` (an existing folder) from now on, or the default again with null. */
  setFolder(path: string | null): Promise<ImportedFolder>;
  scan(): Promise<{ path: string; size: number }[]>;
  read(name: string): Promise<ArrayBuffer>;
  /** Copies a file into the folder (a file of the same name is replaced) and gives its name. */
  keep(name: string, bytes: Uint8Array): Promise<string>;
  remove(name: string): Promise<void>;
}

/** Which edition of the app runs (`app_edition`): a build feature, never a device. */
export interface AppEdition {
  /** The developer edition lists the repository's modules besides the imported ones. */
  listsRepoModules: boolean;
}

/** The MIDI port the app opens through its Rust side (midir). One port at a time. */
export interface MidiHost {
  ports(): Promise<string[]>;
  open(name: string): Promise<void>;
  close(): Promise<void>;
  send(message: Uint8Array): Promise<void>;
  /** The next message; an empty buffer after `timeoutMs` or after `cancel`. */
  recv(timeoutMs: number): Promise<ArrayBuffer>;
  /** End the pending `recv` now (it answers as if its time had run out). */
  cancel(): Promise<void>;
}

/** The USB bulk interface (nusb). One link at a time; the OUT-only pair has no `recv` (the replies come over SysEx). */
export interface BulkHost {
  list(): Promise<BulkListed[]>;
  open(id: string): Promise<void>;
  close(): Promise<void>;
  send(frame: Uint8Array): Promise<void>;
  recv(timeoutMs: number): Promise<ArrayBuffer>;
  cancel(): Promise<void>;
  openOutOnly(id: string): Promise<void>;
  sendOutOnly(frame: Uint8Array): Promise<void>;
  closeOutOnly(): Promise<void>;
}

/** A host stereo capture endpoint. The opaque ID identifies the device even when display names coincide. */
export interface AudioInput {
  id: string;
  name: string;
}

/** The native monitor routes one stereo input to the current system output. */
export interface RemoteAudioHost {
  inputs(): Promise<AudioInput[]>;
  start(input: string): Promise<string>;
  stop(): Promise<void>;
  /** A running stream's failure, if any. */
  status(): Promise<string | null>;
}

export interface PortsHost {
  audio?: RemoteAudioHost;
  midi: MidiHost;
  bulk: BulkHost;
}

/** Firmware patching and the wasm of the shared Rust tools. */
export interface FirmwareHost {
  /** Patch `stock` with the checkout's modules: 4 bytes of JSON length (big endian), the summary JSON, the image. */
  prepare(stock: Uint8Array, options: { restore: boolean; set: string }): Promise<ArrayBuffer>;
  /** The system's save dialog for an image; the path, or null when the user cancels. */
  save(bytes: Uint8Array, name: string): Promise<string | null>;
  /** The built system package, prefixed by the packed runtime version (4 bytes, big endian). */
  systemPackage?(): Promise<ArrayBuffer>;
  systemPackagePlan?: SystemPackage['plan'];
  patchkitWasm(): Promise<ArrayBuffer>;
  /** `dkprof.wasm`: address lookup and load table decoding (the Log pane's names). */
  dkprofWasm(): Promise<ArrayBuffer>;
  sampleWasm(): Promise<ArrayBuffer>;
  /** A file of the WebAssembly module toolchain (`cc1.wasm`, ..., `toolchain.json`, `inputs.bin`: `patchkit:gcc-wasm`, `patchkit:gcc-wasm-inputs`); throws when the build has none. */
  toolchainFile(name: string): Promise<ArrayBuffer>;
  /** Whether the background build of the app's assets (`mise run wb`) is still running: a missing toolchain file is then not built yet, not absent. */
  assetsBuilding(): Promise<boolean>;
}

/** The emulator app shell: the firmware file, the launch, the build. The RPC to the running emulator is `rpc`. */
export interface EmuHost {
  setSource(path: string): Promise<EmuSource | null>;
  /** The system's file dialog for a firmware file; null when the user cancels. */
  pickSyx(start: string | null): Promise<string | null>;
  sourceInfo(): Promise<EmuSource | null>;
  /** The build of the native emulator (the PGO warning reads it); the shape is the UI's (pgo-warning.ts). */
  buildInfo<T>(): Promise<T>;
  launch(): Promise<EmuLaunch>;
  /** The page runs inside the desktop app (false in a plain browser, such as the preview). */
  inApp(): boolean;
  /** The snapshot of the startup firmware, or a refusal when none is selected (the shapes are the UI's: native-runtime.ts). */
  startup<T>(): Promise<T>;
  /** Run the guest for `budget` instructions of the session; the snapshot after it. */
  step<T>(sessionId: number, budget: number): Promise<T>;
  /** Press a key, release it after `hold` instructions; the snapshot after it. */
  tap<T>(sessionId: number, code: number, hold?: number): Promise<T>;
  stop(sessionId: number): Promise<void>;
  /** The status of the default audio output, or null when there is none yet. */
  audioStatus<T>(sessionId: number): Promise<T | null>;
  /** Save a diagnostics report; the path written. */
  saveDiagnostics(name: string, json: string): Promise<string>;
  /** Put a firmware file the user picked in the page into a file the controller reads; its path. */
  stageSyx(bytes: Uint8Array, name: string): Promise<string>;
  /** The card of the Digitakt II built from files (`CardBridge`). */
  card: {
    reset(): Promise<void>;
    stage(name: string, bytes: Uint8Array): Promise<void>;
    load<T>(name: string | null): Promise<T>;
  };
}

/** The operating system's shell. */
export interface ShellHost {
  /** Open the card folder (`card.folder`) in the file manager; the path comes from the controller, not from the page. */
  openCardFolder(): Promise<void>;
  /** Open a finished target run's report folder (`out/runs/dsp-target-*`) in the file manager; `run` is the folder's name, which the controller resolves and checks. */
  openRunFolder(run: string): Promise<void>;
  /** Open the project repository in the default browser; the address is the app's own, not the page's. */
  openRepository(): Promise<void>;
  /** Set the app's icon (Dock, taskbar, app switcher) from PNG bytes. */
  setAppIcon(png: Uint8Array): Promise<void>;
}

/** A consecutive window of stereo source samples, before monitor resampling. */
export interface AnalyzerPcm {
  /** Changes when the source stream restarts, including a change of USB input. */
  generation: number;
  rate: number;
  left: number[];
  right: number[];
}

export interface AnalyzerHost {
  open(source: 'emulator' | 'remote'): Promise<number>;
  read(id: number): Promise<AnalyzerPcm | null>;
  close(id: number): Promise<void>;
}

export type SymbolKind = 'cf' | 'sharc' | 'map';
export type ProfileSymbolKind = 'cf' | 'sharc' | 'catalog';
export interface SymbolImage {
  device: string;
  firmware: string;
  sha256: string;
}
export interface SymbolReview {
  cpu: 'cf' | 'sharc';
  path: string;
  url?: string;
  entries: number[];
}
export interface SymbolImageMap extends SymbolImage {
  json: string;
  review?: SymbolReview;
}
export interface SymbolRelease extends SymbolImage {
  defaults: Record<ProfileSymbolKind, string>;
}
export interface FirmwareProfile extends SymbolImage {
  sources: Record<ProfileSymbolKind, { path: string; override: boolean; error?: string }>;
  review?: SymbolReview;
}
export interface SymbolSource {
  kind: SymbolKind;
  path: string;
  images: SymbolImage[];
  error?: string;
}
export interface SymbolsHost {
  list(): Promise<SymbolSource[]>;
  choose(kind: SymbolKind): Promise<void>;
  remove(path: string): Promise<void>;
  refresh(): Promise<void>;
  maps(stockSha256: string): Promise<Record<string, unknown>[]>;
  profiles?(): Promise<FirmwareProfile[]>;
  chooseProfile?(sha256: string, kind: ProfileSymbolKind): Promise<void>;
  resetProfile?(sha256: string, kind: ProfileSymbolKind): Promise<void>;
  catalogFrame?(path: string, sha256: string, entry?: number): Promise<string>;
  openReview?(path: string, sha256: string, entry?: number): Promise<void>;
  revision(): number;
}

export interface DspQualityModule {
  id: string;
  name: string;
  hasRigCases?: boolean;
}

export interface DspQualityReport {
  folder: string;
  modifiedAtMs: number;
  outcome: 'pass' | 'fail';
}

export interface Host {
  sessions?: import('./session.ts').SessionHost;
  symbols?: SymbolsHost;
  analyzer?: AnalyzerHost;
  dspCapture?: CaptureHost;
  dspQuality?: {
    listModules(): Promise<DspQualityModule[]>;
    listReports(module: string): Promise<DspQualityReport[]>;
    listTargetScenarios?(module: string): Promise<{ name: string; text: string }[]>;
    targetFixture?: import('./target-fixture.ts').TargetFixtureHost;
    checkTakes: import('./target-fixture.ts').CheckTakes;
    run(module: string, onProgress?: (event: DspQualityProgress) => void): Promise<{ folder: string }>;
  };
  fs: FsHost;
  library: LibraryHost;
  imported: ImportedHost;
  edition(): Promise<AppEdition>;
  ports: PortsHost;
  firmware: FirmwareHost;
  emu: EmuHost;
  rpc: EmuRpc;
  shell: ShellHost;
}
