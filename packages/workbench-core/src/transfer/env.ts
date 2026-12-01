// What the Transfer pane takes from the app it runs in. The pane (TransferPage.tsx and the files beside it) is the same code in the
// desktop workbench and on the site; everything that differs is behind this interface. The app builds one `TransferEnv` and gives it to
// `createTransferApp` (app.ts); the app goes to the pages (app-context.ts).
//   desktop: apps/desktop/ui/src/desktop-env.ts (Tauri commands: the library folder, MIDI ports, the emulator, samples, the card)
//   site:    apps/web/src/transfer/web-env.ts (WebMIDI, the built modules the site ships, their sources)
import type { JSX } from 'solid-js';
import type { BulkOpener } from '@digi/dk-session/bulk-select';
import type { DkTransport } from '@digi/dk-session';
import type { JobLogLine } from '../jobs/jobs';
import type { WasmSource } from '../wasm-source';
import type { SystemPackage } from '../runtime/activate-system-package';
import type { Group } from '../modules/module-path';
import type { ManifestNeed } from '../library/manifest.ts';
import type { Target } from './target';
import type { ImportedPage } from '../module-ui/imported-page-loader.ts';
import type { BarInfo } from './transfer-core';
import type { PageCtx } from '../../ui/transfer/TransferParts';

/** A built module file of the library: the path inside the device's folder and its size. */
export interface LibraryFile {
  path: string;
  size: number;
  /**
   * A source module (an imported package or a repository folder) that is listed from its manifest and not compiled: `size` the cached build's size (0 before any build), and `read` compiles it for
   * the device (a compile error is thrown as `CompileError`). Listing never reads it; the install does, for the ticked modules only.
   */
  uncompiled?: { id: string; version: string; group: Group; needs: ManifestNeed[]; requires: string[] };
}

/** The modules the app can offer for install, per device id. */
export interface TransferLibrary {
  /**
   * The .dkm files of the device, its .dks service files as built and the .dkport port files of the firmware versions the app knows (the backend splits them by extension: no separate service source);
   * read again at each call (a rebuild shows up at the next read).
   */
  scan(device: string): Promise<LibraryFile[]>;
  /** The bytes of one file of `scan`. */
  read(device: string, path: string): Promise<Uint8Array>;
  /**
   * Files the user adds (the "Add .dkm" button, a drop): the site keeps them in the library list, to install from there. The desktop leaves it out;
   * its Add puts the files on the card at once. Throws a readable error for a file that is not a .dkm.
   */
  addFiles?(files: { name: string; data: Uint8Array }[]): Promise<string[]>;
  /** Whether the file at `path` (of `scan`) is one the user imported and can remove (`removeFiles`). */
  removable?(path: string): boolean;
  /**
   * Removes the imported files among `paths` (others are ignored) and their cached builds; the desktop moves the files to the Trash. Gives the lines
   * for the Log.
   */
  removeFiles?(paths: string[]): Promise<string[]>;
  /**
   * The Workbench page of an imported package with this module id, checked against its hash and loaded (`createImportedPageLoader`); undefined when no
   * imported package of that id carries a page. Absent where the app runs no imported pages (the site). Throws a readable error for a page that is refused.
   */
  importedPage?(id: string): Promise<ImportedPage | undefined>;
  /**
   * What the library is doing that takes a while (reading or building its modules, compiling an added package), as a short line for the page, and
   * undefined when it is idle. Calls the listener at once with the current line; returns the unsubscribe.
   */
  onNote?(listener: (text: string | undefined) => void): () => void;
}

/** The read-only sources of the library's modules (the site ships them; the desktop's library has none). */
export interface TransferSource {
  /** The source files of a module (paths relative to its folder, `module.toml` first), or none when the site has no source of it. */
  files(id: string): string[];
  /** The text of one of them. */
  read(id: string, path: string): Promise<string>;
}

/** The `[files]` table of a module.toml: the files the module owns under `data/<module id>/` and how the page shows them. */
export interface ModuleFilesSpec {
  /** The module name in its manifest, used for its Workbench page. */
  name: string;
  /** The title of the files area. */
  label: string;
  /** The extensions of the files, without the dot. */
  ext: string[];
  /** The key of the preview in ModuleFilePreview.tsx (`oled-1bit`). */
  preview: string;
}

/** The targets the user can pick: a MIDI port with a device on it, and where the app has one, the emulator. */
export interface TransferTargets {
  /** The app has an emulator target (the site has not: its first target is a MIDI port, or none until one is there). */
  emulator: boolean;
  /** The app shows the one target selector in its own title bar (the desktop workbench): the pages leave theirs out. */
  inHeader?: boolean;
  /** The names of the MIDI ports that a device can be on. */
  ports(): Promise<string[]>;
  /** Open the target (a MIDI port is opened here) and give its transport. The transport owns the link: `recover` and `close` are on it. */
  open(target: Target): Promise<DkTransport>;
  /** The text of a request on the `none` target: why there is no port (the site: no Web MIDI, no permission), and what to do. Asks again when it can. */
  whyNone?(): Promise<string>;
  /** Called before each request of a target; it throws when the target cannot answer now (a paused emulator). */
  preflight?(target: Target): Promise<void>;
}

/** One run of the pane (Installing, Deleting, ...), for the app's log. */
export interface TransferRun {
  /** The page's busy label: Installing, Restarting, Uploading, Deleting, Creating. */
  what: string;
  target: string;
  /** The error text of a failed run. */
  error?: string;
  cancelled?: boolean;
  /** A cancelled upload run: what it did (`87 of 357 uploaded, 270 not sent`). */
  counts?: string;
  /** The text the progress bar ended with. */
  message?: string;
  /** The events of the run (Modules mode), one line each. */
  lines: string[];
}

/** The Samples mode, which only the desktop app has (it needs the folders of the computer). The pane shows the mode only when this is given. */
export interface SamplesSlot {
  /** The body of the mode: both columns. */
  Mode: (props: { ctx: PageCtx }) => JSX.Element;
  /** Read both sides of the mode (throws when either fails). */
  read(): Promise<void>;
  /** The current read has lost its target binding or started while the target was switching. */
  readInterrupted(): boolean;
  /** Refresh only local files, without contacting the target. */
  readLocal(): Promise<void>;
  /** The bar along the bottom for a running or finished upload. */
  bar(busy: string): { info: BarInfo; running: boolean } | undefined;
  /** The bytes of the picked sample files, for the storage bar's preview (0 when nothing is picked). */
  pendingBytes?(): number;
  /** One line per file of the last upload run, for the Log. */
  lines?(): string[];
  /** The light poll of the chosen folder: true when its listing changed (and the pane reads again). */
  localChanged(): Promise<boolean>;
}

/**
 * The USB bulk link of the usb-fast module (docs/plans/usb-fast.md). An app gives this only where it can open one (the desktop app: Tauri; the site: WebUSB
 * in Chrome); a consumer (the samples backend) uses it when a candidate answers the nonce handshake (bulk-select.ts) and else stays on SysEx.
 */
export interface TransferBulk extends BulkOpener {
  /** The site: ask the user for the device (WebUSB's chooser; needs a click). Only an explicit action calls it, a link never asks by itself. */
  requestAccess?(): Promise<void>;
}

export interface TransferEnv {
  library: TransferLibrary;
  /** The wasm files of the app (`patchkit.wasm`: its `pk_needs` tells what a .dkm takes of the device). */
  wasm: WasmSource;
  /** The name of the device with this id (`[device] name`). */
  deviceName(device: string): Promise<string>;
  targets: TransferTargets;
  /** The bulk link, where the app can open one. */
  bulk?: TransferBulk;
  /** The Source link of a library row and its panel; the pane shows them only when this is given. */
  source?: TransferSource;
  /** The `[files]` table of the module with this id, or none; the pane shows a files area only for a module that has one. */
  moduleFiles?(id: string): ModuleFilesSpec | undefined;
  /** The app's log of what happened (a run that ended, with its result). */
  logRun(run: TransferRun): void;
  /** The app's Log, one line of a running job (its start, a note, a library result): the page keeps no run lines of its own. */
  logJob(line: JobLogLine): void;
  /** The devices whose library can be browsed before a device answers. */
  libraryDevices?: string[];
  /** Only the desktop app has these; the pane shows a part only when it is given. */
  extras?: {
    samples?: SamplesSlot;
    /** The trusted build artifact for system package recovery. */
    systemPackage?(): Promise<SystemPackage>;
    /** A job ended (the Files page and its card-folder strip read the folder now and again after its quiet period). */
    onJobEnd?(): void;
    /** Reload the emulator with the digikit runtime (the desktop): offered next to an "emulator runs without the runtime" error. */
    reloadWithRuntime?: () => void;
  };
}
