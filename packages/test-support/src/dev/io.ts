import fs from 'node:fs';
import path from 'node:path';
import { registry } from '@digi/devices/node';
import { daemonBinary, FIRMWARE, snapshotStore } from '../emulator/devices.ts';
import { closureOf, readManifest } from '../emulator/module-manifests.ts';
import { Session, type Device } from '../index.ts';
import { patchkit } from '../rig/patchkit-exec.ts';
import { buildDevCard } from './card.ts';
import { devEmuOf } from './emu.ts';
import { answers, IDLE_EXIT_SECONDS, lockRunDir, quitDaemon } from './kept.ts';
import { coreLibrary, daemonIdentity, devRunsRoot, runDirName } from './request.ts';
import type { DevIo } from './run.ts';

/** The builds can take minutes (ColdFire C, Rust crates, the SHARC+ assembler): patchkit gets a generous bound. */
const PATCHKIT_TIMEOUT_MS = 900_000;

const binaryOf = (device: Device): string | undefined => {
  try {
    return daemonBinary(device);
  } catch {
    return undefined; // not built: the key is empty and the boot says what to build
  }
};

/** The real effects of the dev loop: patchkit, the module manifests, the daemons and the card cache. */
export function realIo(): DevIo {
  const sessionOptions = (device: Device, dsp: 'zero' | 'sharc') => ({
    device,
    firmware: FIRMWARE[device as keyof typeof FIRMWARE],
    dsp,
  });
  return {
    manifest: (id) => readManifest(id),
    patchSets: (device) => registry().get(device).patchSets,
    closure: (roots) => closureOf(roots),
    async patchkit(args) {
      try {
        const { stdout } = await patchkit(args, { timeout: PATCHKIT_TIMEOUT_MS });
        return { stdout };
      } catch (error) {
        const e = error as { stderr?: string; stdout?: string; message?: string };
        throw new Error(
          `patchkit ${args[0]}: ${(e.stderr || e.stdout || e.message || '').trim().replace(/^patchkit: /, '')}`,
        );
      }
    },
    runDirFor: (request, dsp) =>
      path.join(
        devRunsRoot(),
        runDirName(request, dsp, daemonIdentity(binaryOf(request.device), coreLibrary(request.device))),
      ),
    workDir(runDir) {
      const dir = path.join(runDir, 'pack');
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    },
    root: devRunsRoot(),
    lock: (runDir, onWait) => lockRunDir(runDir, onWait),
    answers,
    quit: quitDaemon,
    async attach(runDir, request, dsp) {
      if (!(await answers(runDir))) return undefined;
      const session = await Session.attach({ ...sessionOptions(request.device, dsp), runtime: {} }, runDir);
      return devEmuOf(session, dsp);
    },
    async boot({ request, dsp, runDir, patchSet, cardImage }) {
      const binary = daemonBinary(request.device);
      const snapshotDir = snapshotStore(binary, request.device);
      if (snapshotDir) fs.mkdirSync(snapshotDir, { recursive: true });
      const session = await Session.start({
        ...sessionOptions(request.device, dsp),
        binary,
        runDir,
        snapshotDir,
        runtime: { patchSet },
        cardImage: async () => cardImage,
        kept: { idleExitSeconds: IDLE_EXIT_SECONDS },
      });
      return devEmuOf(session, dsp);
    },
    buildCard: (device, plan) => buildDevCard(device, plan),
    now: () => Date.now(),
    log: (line) => console.error(line),
  };
}
