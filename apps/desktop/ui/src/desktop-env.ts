// The desktop workbench's side of the Transfer pane (packages/workbench-core/src/transfer/env.ts): the library folder of built modules, the MIDI ports and
// the emulator through the Host (host/host.ts), the samples mode and the card-folder strip of the Files page. main.tsx builds it with `createDesktopApps`.
import { EmuBulkLink, type BulkOpener, type UsbPortAddresses } from '@digi/dk-session';
import { deviceNameOf, runtimeDeviceIds } from '@digi/workbench-core/data/device-profiles.ts';
import type { TransferApp } from '@digi/workbench-core/transfer/app.ts';
import type { SamplesSlot, TransferEnv } from '@digi/workbench-core/transfer/env.ts';
import type { Target } from '@digi/workbench-core/transfer/target.ts';
import { bumpCardRefresh } from './card-state';
import { readSystemPackage } from './system-package';
import { portAddressesOf } from './usb-port-data';
import type { FlashStatus } from './emulator-flash';
import { hostWasmSource } from './desktop-wasm';
import { windowPageEnv } from './page-modules';
import { TauriBulkLink } from '@digi/workbench-core/host/bulk-link.ts';
import { EmuUsbTransport, emulatorMode } from '@digi/workbench-core/host/emu-transport.ts';
import type { LogWriter } from './log-state';
import { jobEntry, transferEntry } from './log-core';
import type { Host } from '@digi/workbench-core/host/host.ts';
import type { BlobStore } from '@digi/workbench-core/blob-store.ts';
import { importedSource } from '@digi/workbench-core/library/imported-source.ts';
import { modulesTransferLibrary } from '@digi/workbench-core/library/modules-transfer-library.ts';
import { toolchainInputsId, wasmModuleCompilerIfAvailable } from '@digi/workbench-core/library/wasm/wasm-compiler.ts';
import { waitingCompiler } from '@digi/workbench-core/library/wasm/waiting-compiler.ts';
import { DkNeeds } from '@digi/workbench-core/modules/dkneeds.ts';
import type { TransferLibrary } from '@digi/workbench-core/transfer/env.ts';
import type { WorkerFactory } from '@digi/workbench-core/workers.ts';
import { MidiPortTransport } from '@digi/workbench-core/host/midi-transport.ts';
export const PAUSED =
  'The emulator is paused: nothing would run the transfer. Resume it (the Run button of the workbench), then try again.';

/** The USB port table addresses of the firmware the status reports (`cf` is absent while no firmware runs: no bulk link). */
export async function portsOfStatus(
  status: Pick<FlashStatus, 'cf'>,
  lookup: typeof portAddressesOf = portAddressesOf,
): Promise<UsbPortAddresses | undefined> {
  const cf = status.cf;
  return cf ? lookup(cf.device, cf.version) : undefined;
}

/** What the build of imported packages needs from the app: the worker factory of the compile worker and a store for the build cache. */
export interface ModuleBuildDeps {
  workers: WorkerFactory<'compile'>;
  blobs: BlobStore;
}

/**
 * The Transfer environment of the desktop app over `host`. `app` is the app that will own it (the bulk link uses its
 * target and page state); it is a function because the app is built from the environment.
 */
export function createDesktopEnv(
  host: Host,
  app: () => TransferApp,
  writer: LogWriter,
  samples: SamplesSlot,
  reloadWithRuntime: () => void,
  modules: ModuleBuildDeps,
): TransferEnv {
  const emulatorCall = <T>(method: string, params?: Record<string, unknown>) => host.rpc.call<T>(method, params ?? {});
  /** The bulk opener of the connected emulator's firmware: its USB port table addresses come from that firmware's port file. */
  const emulatorBulk: Pick<BulkOpener, 'candidates' | 'open'> = {
    async candidates() {
      const ports = await emulatorPorts();
      return ports ? EmuBulkLink.opener(emulatorCall, ports).candidates() : [];
    },
    async open(id) {
      const ports = await emulatorPorts();
      if (!ports) throw new Error('the emulator runs a firmware with no port file');
      return EmuBulkLink.opener(emulatorCall, ports).open(id);
    },
  };
  const emulatorPorts = async () => {
    return portsOfStatus(await emulatorCall<FlashStatus>('status'));
  };
  /** The built services and port files of the device are copied into the library folder before it is read (the modules are compiled when installed). */
  const services = new Map<string, Promise<void>>();
  const copyServices = (device: string): Promise<void> => {
    let run = services.get(device);
    if (!run) {
      run = host.library
        .services(device)
        .then((failed) =>
          failed.forEach((f) =>
            writer.logInput({ source: 'transfer', level: 'error', text: `could not copy ${f.id}`, detail: f.error }),
          ),
        )
        .finally(() => services.delete(device));
      services.set(device, run);
    }
    return run;
  };

  const wasm = hostWasmSource(host);
  /** The repository's services and port files (the developer edition); its modules are listed from the manifests (`repoModules`). */
  const repo: TransferLibrary = {
    scan: async (device) => {
      await copyServices(device);
      return host.library.scan(device);
    },
    read: async (device, path) => new Uint8Array(await host.library.read(device, path)),
  };
  let inputsId: Promise<string> | undefined;
  const library = modulesTransferLibrary({
    base: async () => ((await host.edition()).listsRepoModules ? repo : undefined),
    repoModules: {
      manifests: () => host.library.manifests(),
      package: async (id) => new Uint8Array(await host.library.package(id)),
    },
    imported: importedSource(host.imported),
    blobs: modules.blobs,
    async load(note) {
      const needs = await DkNeeds.create(await wasm.bytes('patchkit.wasm'));
      // the toolchain may still be building in the background (`mise run wb`): the first build asks for the compiler, and waits for it
      const compiler = waitingCompiler({
        resolve: () => wasmModuleCompilerIfAvailable({ workers: modules.workers, wasm }),
        building: () => host.firmware.assetsBuilding(),
        note,
      });
      return {
        dkmod: { read: (bytes) => needs.dkmod(bytes), page: (bytes) => needs.dkmodPage(bytes) },
        needsOf: (bytes) => needs.of(bytes),
        compiler,
      };
    },
    pages: windowPageEnv,
    async versions() {
      // the runtime and SDK headers of a build are the ones in the inputs bundle
      inputsId ??= toolchainInputsId(wasm);
      const id = await inputsId;
      return { runtimeVersion: id, sdkVersion: id };
    },
    devices: [...runtimeDeviceIds],
    keepMap: (device, id, json) => host.library.storeMap(device, id, json),
    baseNote: () => 'Reading the library…',
  });

  const env: TransferEnv = {
    libraryDevices: [...runtimeDeviceIds],
    library,
    wasm,
    deviceName: async (device) => deviceNameOf(device),
    // the Emulator target has its own bulk link (the daemon's usb.bulk.in/out), so the pill and the transfers there follow the same path as a device
    bulk: {
      candidates: () =>
        app().target.target().kind === 'emulator'
          ? emulatorBulk.candidates()
          : TauriBulkLink.candidates(host.ports.bulk),
      open: (id) => (id === 'emulator' ? emulatorBulk.open(id) : TauriBulkLink.open(host.ports.bulk, id)),
      // the OUT-only interface of a real device (USB AUDIO/MIDI mode); the Emulator target has none here
      outOnlyCandidates: () =>
        app().target.target().kind === 'emulator'
          ? Promise.resolve([])
          : TauriBulkLink.outOnlyCandidates(host.ports.bulk),
      openOutOnly: (id, poll) => TauriBulkLink.openOutOnly(host.ports.bulk, id, poll),
    },
    targets: {
      emulator: true,
      inHeader: true,
      ports: () => host.ports.midi.ports(),
      async open(t: Target) {
        if (t.kind === 'emulator') return new EmuUsbTransport(host.rpc);
        if (t.kind === 'none') throw new Error('No MIDI port.');
        return MidiPortTransport.open(host.ports.midi, t.port);
      },
      async preflight(t: Target) {
        if (t.kind === 'emulator' && (await emulatorMode(host.rpc)) === 'paused') throw new Error(PAUSED);
      },
    },
    logRun: (run) => writer.logInput(transferEntry(run)),
    logJob: (line) => writer.logInput(jobEntry(line)),
    extras: {
      samples,
      reloadWithRuntime,
      systemPackage: host.firmware.systemPackage && (() => readSystemPackage(host.firmware)),
      onJobEnd() {
        // the card-folder strip reads the folder now and again after the emulator's quiet period (the folder follows the card about 2 s later)
        bumpCardRefresh();
        window.setTimeout(bumpCardRefresh, 2500);
      },
    },
  };
  return env;
}
