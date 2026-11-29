// The desktop side of the default modules (packages/workbench-core/src/firmware/default-modules-core.ts): the install over the protocol session of the flashed
// device or of the emulator, with the built .dkm of the library folder (`out/modules/<device>`). The Transfer pane's calls do the upload and the
// restart; the list is in default-modules-data.ts.
import type { DkSession } from '@digi/dk-session';
import {
  installDefaults,
  type DefaultOps,
  type DefaultProgress,
} from '@digi/workbench-core/firmware/default-modules-core.ts';
import type { FirmwareEnv } from '@digi/workbench-core/firmware/env.ts';
import {
  install,
  restartDevice,
  type InstallDeps,
  type LibraryModule,
  type TransferEvent,
} from '@digi/workbench-core/modules/dktransfer.ts';
import type { TransferApp } from '@digi/workbench-core/transfer/app.ts';
import { entries, waitForRuntime } from './default-modules-data';

/** What `build` gets of the library: the one compile step of Transfer's Install (`TransferApp.loadCompiled`). */
export type CompileLibrary = (
  ids: string[],
  onEvent: (e: TransferEvent) => void,
) => Promise<{ library: LibraryModule[]; failed: string[] }>;

/** The operations of the install run over a session; `compile` gives the library with the modules built for the device (cached or compiled); with `deps` each module comes with the services it needs. */
export function sessionOps(s: DkSession, compile: CompileLibrary, deps?: InstallDeps): DefaultOps {
  let library: LibraryModule[] = [];
  return {
    async build(ids, progress) {
      const reasons: Record<string, string> = {};
      const got = await compile(ids, (e) => {
        if (e.event === 'build') progress(`Building ${String(e.id)}`);
        else if (e.event === 'compile-failed') reasons[String(e.id)] = String(e.log);
      });
      library = got.library;
      for (const id of got.failed) reasons[id] ??= 'see the Log';
      return reasons;
    },
    pathOf: (id) => library.find((m) => m.id === id)?.path,
    waitForRuntime: () => waitForRuntime(s),
    async upload(id) {
      const r = await install(s, [id], library, undefined, deps);
      if (r.refused?.length)
        throw new Error(
          `not installed: it needs the ${r.refused[0]!.service} service and the workbench has no matching one (${r.refused[0]!.kind})`,
        );
      return r.uploaded.includes(id) ? 'uploaded' : 'same';
    },
    loaded: async () => (await s.modules()).map((m) => m.name),
    select: (paths) => s.select(paths),
    async restart(opts) {
      return (await restartDevice(s, undefined, opts)).loaded;
    },
  };
}

/** The default modules of the desktop app over the session of the flashed device or of the emulator (`app` is the app that owns the sessions). */
export function createDesktopDefaultModules(app: () => TransferApp): NonNullable<FirmwareEnv['defaultModules']> {
  return {
    entries,
    async install(where, device, ids, progress: (p: DefaultProgress) => void, opts) {
      const { target, connection, loadCompiled, installDeps } = app();
      // after a flash the device re-enumerated: the port handle may be the one before the restart
      if (where === 'device') await target.reconnect();
      const s = await (where === 'emulator' ? target.emulatorSession() : target.session());
      const deps = await installDeps(device);
      return connection.asked(() =>
        installDefaults(
          sessionOps(s, (want, emit) => loadCompiled(device, want, emit), deps),
          ids,
          progress,
          opts,
        ),
      );
    },
  };
}
