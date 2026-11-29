// The Transfer backend of one app (createTransferBackend): the protocol client and the Transfer logic of packages/workbench-core/src/modules (TypeScript), over the selected target (target.ts).
// What differs between the apps comes from the environment (env.ts): the library of built modules, patchkit.wasm and the transports.
// Nothing is built here and no process is started.
import { DkNeeds, type NeedsLike } from '../modules/dkneeds';
import { setFitReader } from '../modules/fit';
import { RUNTIME_SERVICE_NAMES, fileHashHex, fmtVersion, storePath } from '@digi/dk-session';
import type { DkInfoFull, DkSession } from '@digi/dk-session';
import { NoRuntimeError, isCancelled, isTimeout } from '../modules/backend';
import {
  nameHash,
  serviceFileOf,
  portFileOf,
  type PortFile,
  type RuntimeIdentity,
  type ServiceFile,
} from '../modules/services';
import {
  PORT_EXT,
  SERVICE_EXT,
  buildView,
  deleteFiles,
  install,
  libraryModule,
  liveModules,
  listModuleFiles,
  mergeView,
  moduleFilePath,
  moduleFilesFolder,
  putModuleFile,
  readStoreFile,
  removeModuleFile,
  restartDevice,
  refreshServices,
  type InstallDeps,
  type LibraryModule,
  type LiveOp,
  type TransferEvent,
  type TransferView,
  uncompiledModule,
} from '../modules/dktransfer';
import { RPC_SOFTWARE_VERSION, parseSoftwareVersion } from './connection-core';
import type { createModuleInventory } from './module-inventory';
import type { ConnectionApp } from './connection-state';
import type { ServiceRefusal } from '../modules/services';
import type { WasmSource } from '../wasm-source';
import { compileTicked } from './compile-ticked.ts';
import type { LibraryFile, TransferEnv } from './env';
import { addToBootSelection, type BootSelectionResult } from './boot-selection';
import { targetLabel, type TargetApp } from './target';

/** What an install did: the modules whose bytes were sent, the modules verified already on the card (same hash), and the modules refused by the service check. */
export interface InstallResult {
  uploaded: string[];
  onCard: string[];
  refused: ServiceRefusal[];
  /** The ticked modules that did not compile for the device (their log is in a `compile-failed` event); they were not installed. */
  failed: string[];
}

export interface BackendDeps {
  env: TransferEnv;
  target: Pick<TargetApp, 'target' | 'checkRuntime' | 'session'>;
  inventory: ReturnType<typeof createModuleInventory>;
  connection: Pick<ConnectionApp, 'asked' | 'noteConnection'>;
  /** Makes the needs reader from the app's wasm (default: patchkit.wasm in `DkNeeds`); a test gives a stub. */
  needs?: (wasm: WasmSource) => Promise<NeedsLike>;
  /**
   * Service seams (R12-7). The services and the port files come from the library: `env.library.scan` also lists `.dks` and `.dkport` files, which the
   * backend splits off by their extension. Install and the view are service-aware when the library has `.dks` files; a service goes on the card as
   * built, with the port file whose FW item equals the device's `fw_id`.
   */
  /** The runtime of the device as the service check sees it (default: its version, the INFO `svc_abi` and `fw_id`; a runtime that reports none of them is not checked, and has no port file). */
  runtimeIdentity?: (info: DkInfoFull) => RuntimeIdentity;
  /** The name hashes of the services the runtime provides itself (default: the generated `RUNTIME_SERVICE_NAMES`). */
  runtimeServices?: Set<number>;
}

export function createTransferBackend({
  env,
  target: targetApp,
  inventory,
  connection,
  needs: makeNeeds = async (wasm) => DkNeeds.create(await wasm.bytes('patchkit.wasm')),
  runtimeIdentity = (info) => ({ version: info.runtime, fingerprint: info.svc_abi, fw: info.fw_id }),
  runtimeServices = new Set(RUNTIME_SERVICE_NAMES.map(nameHash)),
}: BackendDeps) {
  const { target, checkRuntime, session: running } = targetApp;
  const { asked, noteConnection } = connection;
  let needsReader: Promise<NeedsLike> | undefined;
  /** What a .dkm takes of the device and whether it fits: patchkit.wasm's `pk_needs` and `pk_fit`, loaded once (a failed load is tried again at the next use). */
  function needs(): Promise<NeedsLike> {
    needsReader ??= makeNeeds(env.wasm)
      .then((r) => {
        setFitReader(r); // the fit rule of the rows comes from the same wasm
        return r;
      })
      .catch((e) => {
        needsReader = undefined;
        throw e;
      });
    return needsReader;
  }

  /** The built modules of the device's folder, read again each time (a rebuild in a terminal shows up at the next read). `files` is a scan the caller made and also gives to `installDeps` (one scan serves both). */
  async function loadLibrary(device: string, files?: LibraryFile[]): Promise<LibraryModule[]> {
    const reader = await needs();
    const { library } = env;
    const out: LibraryModule[] = [];
    files ??= await library.scan(device);
    for (const f of files) {
      if (f.path.endsWith(SERVICE_EXT) || f.path.endsWith(PORT_EXT)) continue;
      if (f.uncompiled) {
        out.push({ ...uncompiledModule({ ...f.uncompiled, size: f.size }), entry: f.path }); // read only when installed: `read` compiles it
        continue;
      }
      const m = await libraryModule(await library.read(device, f.path), (b) => reader.of(b));
      if (m) out.push({ ...m, entry: f.path });
    }
    return out;
  }

  /**
   * The library with the ticked source modules compiled for the device (the cached build or a compile; a module that does not build is told in the Log and
   * listed in `failed`, the others go on). The one path of every install: Transfer's and the default modules'.
   */
  async function loadCompiled(
    device: string,
    ids: string[],
    onEvent: (e: TransferEvent) => void,
  ): Promise<{ library: LibraryModule[]; failed: string[]; files: LibraryFile[] }> {
    const files = await env.library.scan(device);
    const listed = await loadLibrary(device, files);
    const reader = await needs();
    const { library, failed } = await compileTicked(
      listed,
      files,
      ids,
      (path) => env.library.read(device, path),
      (b) => reader.of(b),
      onEvent,
    );
    return { library, failed, files };
  }

  /** The `.dks` and `.dkport` files of the library for the device, from one scan (a file that is no service or port file is left out). */
  async function loadProviders(
    device: string,
    scan?: LibraryFile[],
  ): Promise<{ services: ServiceFile[]; ports: PortFile[] }> {
    const { library } = env;
    const services: ServiceFile[] = [];
    const ports: PortFile[] = [];
    const files = scan ?? (await library.scan(device));
    for (const f of files) {
      const isService = f.path.endsWith(SERVICE_EXT);
      if (!isService && !f.path.endsWith(PORT_EXT)) continue;
      const bytes = await library.read(device, f.path);
      const ext = isService ? SERVICE_EXT : PORT_EXT;
      const stem = (f.path.split('/').pop() ?? f.path).slice(0, -ext.length);
      if (isService) {
        const file = serviceFileOf(stem, bytes, fileHashHex(bytes));
        if (file) services.push(file);
      } else {
        const file = portFileOf(stem, bytes, fileHashHex(bytes));
        if (file) ports.push(file);
      }
    }
    return { services, ports };
  }

  /** The service-aware install and view inputs for the device, or none when the library has no service. */
  async function installDeps(device: string, scan?: LibraryFile[]): Promise<InstallDeps | undefined> {
    const { services, ports } = await loadProviders(device, scan);
    if (services.length === 0 && ports.length === 0) return undefined;
    const reader = await needs();
    return {
      services,
      ports,
      runtimeIdentity,
      runtimeServices,
      needsOf: (b) => reader.of(b),
    };
  }

  /** The OS version per target, asked once per page (also when it fails: the stock firmware answers SoftwareVersion, a device that does not leaves it out). */
  const osVersions = new Map<string, Promise<string | undefined>>();
  function osVersion(s: {
    rpc(type: number, payload?: Uint8Array, timeoutMs?: number): Promise<Uint8Array>;
  }): Promise<string | undefined> {
    const key = targetLabel(target());
    let known = osVersions.get(key);
    if (!known) {
      known = s.rpc(RPC_SOFTWARE_VERSION, undefined, 1500).then(parseSoftwareVersion, () => undefined);
      osVersions.set(key, known);
    }
    return known;
  }

  /** INFO, telling "no runtime" from "no reply". Only a timeout counts as no answer (E_BUSY or a protocol error prove the runtime answered,
   * so they are thrown). After a quick INFO times out, the stock SoftwareVersion (every firmware answers it, with or without the runtime)
   * says whether the device is there at all. When it is, a runtime may still be starting or busy: two more quick INFOs, 1 s apart, before
   * "no runtime". With no answer to SoftwareVersion either, the full INFO with its retries decides. */
  async function probeInfo(s: DkSession): Promise<DkInfoFull> {
    const quick = async (): Promise<DkInfoFull | undefined> => {
      try {
        return await s.info(true);
      } catch (e) {
        if (isTimeout(e)) return undefined;
        throw e;
      }
    };
    const first = await quick();
    if (first) return first;
    const os = await s.rpc(RPC_SOFTWARE_VERSION, undefined, 1500).then(parseSoftwareVersion, (e: unknown) => {
      if (isCancelled(e)) throw e;
      return undefined;
    });
    if (!os) return s.info();
    for (let i = 0; i < 2; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      const again = await quick();
      if (again) return again;
    }
    throw new NoRuntimeError(
      `${targetLabel(target())} answers (OS ${os}) but runs no digikit runtime. Flash it on the Firmware page.`,
    );
  }

  /** The session, and its INFO: the answer is what the connection indicator shows. */
  async function opened() {
    const selected = target();
    await asked(async () => checkRuntime(selected));
    const s = await asked(running);
    const info = await asked(() => probeInfo(s));
    const os = await osVersion(s);
    const name = await env.deviceName(info.port);
    if (target() !== selected) throw new Error('The selected target changed.');
    noteConnection({
      type: 'answered',
      device: {
        id: info.port,
        name,
        ...(os ? { os } : {}),
        runtime: fmtVersion(info.runtime),
      },
    });
    return { s, info };
  }

  function libraryView(device: string, library: LibraryModule[]): TransferView {
    return { device, runtime: '', free_bytes: 0, loaded: [], capacity: null, ...mergeView(library, [], [], null, {}) };
  }

  const transferBackend = {
    /** The merged list: the library folder and what the device holds (INFO, LIST, MODULES, CAPACITY, READ). */
    async list(
      device: string,
      showLibrary: (view: TransferView) => void,
      showModules?: (view: TransferView) => void,
    ): Promise<TransferView> {
      const selected = target();
      let actualDevice: string | undefined;
      const local = env.library.scan(device).then(async (files) => {
        const library = await loadLibrary(device, files);
        if (!actualDevice || actualDevice === device) showLibrary(libraryView(device, library));
        return { files, library };
      });
      // The provisional library can fail, or belong to a different device. Only the selected device's library is required.
      void local.catch(() => {});
      let remote: Awaited<ReturnType<typeof opened>>;
      try {
        remote = await opened();
      } catch (error) {
        await local.catch(() => {});
        throw error;
      }
      const { s, info } = remote;
      actualDevice = info.port;
      if (target() !== selected) throw new Error('The selected target changed.');
      const readLoaded = inventory.reader();
      const same = info.port === device ? await local : undefined;
      const files = same?.files ?? (await env.library.scan(info.port));
      const library = same?.library ?? (await loadLibrary(info.port, files));
      if (!same) showLibrary(libraryView(info.port, library));
      const deps = await installDeps(info.port, files);
      if (target() !== selected) throw new Error('The selected target changed.');
      return asked(() => buildView(s, library, deps, { info, readLoaded, showModules }));
    },
    /** The library alone, for a device id: nothing is read from a device. */
    async listLibrary(device: string): Promise<TransferView> {
      const library = await loadLibrary(device);
      return libraryView(device, library);
    },
    /** Upload and VERIFY the modules (the same file hash is not sent again), with the services they need when the library has them. The device's selection is not touched. */
    async install(modules: string[], onEvent: (e: TransferEvent) => void): Promise<InstallResult> {
      const { s, info } = await opened();
      const { library, failed, files } = await loadCompiled(info.port, modules, onEvent);
      const ids = modules.filter((id) => !failed.includes(id));
      if (ids.length === 0) return { uploaded: [], onCard: [], refused: [], failed };
      const deps = await installDeps(info.port, files);
      const out = await asked(() => install(s, ids, library, onEvent, deps));
      return { uploaded: out.uploaded, onCard: out.onCard, refused: out.refused ?? [], failed };
    },
    /**
     * The Flash job's share, once the flashed runtime answers (it may still be booting: asked again for about a minute): the services the modules on
     * the card need are replaced, the unused ones deleted (`refreshServices`). Nothing happens without services in the library.
     */
    async refreshServices(device: string, onEvent: (e: TransferEvent) => void): Promise<string[]> {
      const deps = await installDeps(device);
      if (!deps) return [];
      let last: unknown;
      for (let i = 0; i < 30; i++) {
        try {
          const { s, info } = await opened();
          const library = await loadLibrary(info.port);
          return await asked(() => refreshServices(s, deps, library, onEvent));
        } catch (e) {
          if (isCancelled(e)) throw e;
          last = e;
          await new Promise((r) => setTimeout(r, 2000));
        }
      }
      throw last;
    },
    /** DELETE the files from the card (one request each, confirmed with LIST). The device's selection is not touched. */
    async remove(paths: string[], onEvent: (e: TransferEvent) => void): Promise<void> {
      const selected = target();
      await asked(async () => checkRuntime(selected));
      const s = await asked(running);
      await asked(() => deleteFiles(s, paths, onEvent));
    },
    /** The files of a module under `data/<module id>/` on the card: name and size. */
    async listModuleFiles(moduleId: string): Promise<{ name: string; size: number }[]> {
      const { s } = await opened();
      const folder = moduleFilesFolder(moduleId);
      const entries = await asked(() => listModuleFiles(s, moduleId));
      return entries.map((e) => ({ name: e.path.slice(folder.length), size: e.size }));
    },
    /** Upload one file of a module and VERIFY it on the card. */
    async putModuleFile(
      moduleId: string,
      name: string,
      bytes: Uint8Array,
      progress: (sent: number, total: number) => void,
    ): Promise<void> {
      const s = await asked(running);
      await asked(() => putModuleFile(s, moduleId, name, bytes, progress));
    },
    /** The bytes of one file of a module on the card (READ). */
    async readModuleFile(moduleId: string, name: string): Promise<Uint8Array> {
      const s = await asked(running);
      const path = moduleFilePath(moduleId, name);
      return asked(() => readStoreFile(s, path));
    },
    /** DELETE one file of a module from the card. */
    async removeModuleFile(moduleId: string, name: string): Promise<void> {
      const s = await asked(running);
      await asked(() => removeModuleFile(s, moduleId, name));
    },
    /** LOAD, UNLOAD or RELOAD the module (or service) files at `paths` without a boot: `liveModules`, the function `wb transfer load|unload|reload` calls. A refusal or a failure is in the result, not thrown. */
    async live(op: LiveOp, paths: string[], onEvent: (e: TransferEvent) => void = () => {}) {
      const selected = target();
      await asked(async () => checkRuntime(selected));
      const s = await asked(running);
      return asked(() => liveModules(s, op, paths, onEvent));
    },
    /** RESTART the emulated device, wait for the boot and report what loaded. */
    async restart(onEvent: (e: TransferEvent) => void): Promise<void> {
      const s = await asked(running);
      await asked(() => restartDevice(s, onEvent));
    },
    /** Add the card paths to the device's boot selection (the old entries stay), restart, wait for the boot and report what loaded (`addToBootSelection`). */
    async addToBootSelection(paths: string[], onEvent: (e: TransferEvent) => void): Promise<BootSelectionResult> {
      const s = await asked(running);
      return asked(() => addToBootSelection(s, paths, { emit: onEvent }));
    },
    /** Put .dkm files from outside the library on the card (the same file hash is not sent again); returns what was done, one line each. */
    async add(files: { name: string; data: Uint8Array }[]): Promise<string[]> {
      const s = await asked(running);
      return asked(async () => {
        const onCard = new Map((await s.list()).map((e) => [e.path, e.hash]));
        const lines: string[] = [];
        for (const f of files) {
          const path = storePath(f.name);
          if (onCard.get(path) === fileHashHex(f.data)) {
            lines.push(`${path}: already on the card`);
            continue;
          }
          await s.put(path, f.data);
          lines.push(`Added ${path}`);
        }
        return lines;
      });
    },
  };

  return { transferBackend, loadLibrary, loadCompiled, installDeps };
}
export type TransferBackendApp = ReturnType<typeof createTransferBackend>;
