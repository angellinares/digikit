import fs from 'node:fs';
import type { Device } from '../index.ts';
import { cachedRunDir, daemonBinary, FIRMWARE, snapshotStore } from '../emulator/devices.ts';
import { liveCard } from '../card/live-card.ts';
import type { RunDirPolicy } from './rig-defaults.ts';

/** The snapshot store of the daemon build, made if missing (the claim of a run dir does this for the sessions that claim one). */
function sharedSnapshotDir(binary: string, device: Device): string | undefined {
  const dir = snapshotStore(binary, device);
  if (dir) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * The files of a session that starts on the cached live card (a fresh rig, a stock emulator): the run dir by policy, the shared snapshot store and
 * the card of `liveCard`. `blank` leaves the card to the daemon (a test of the stock initialisation of a blank card); `stableBlocks` replaces the stable period
 * of the card's selection record (0: the runtime's default of 30 s, for a test of the boot counter). Only a `cached` rig uses the cached run dir (a pid-locked dir);
 * a `temporary` one (mirror or `fresh`, whose mirror folder must start empty) takes the snapshot store alone, which is keyed by what the card holds, not by the run dir.
 */
export function liveSessionFiles(
  device: Device,
  policy: Extract<RunDirPolicy, 'cached' | 'temporary'>,
  card: { blank?: boolean; stableBlocks?: number; image?: () => Promise<string> } = {},
) {
  const binary = daemonBinary(device);
  const claim = policy === 'cached' ? cachedRunDir(device) : undefined;
  return {
    ...(card.blank ? {} : { cardImage: card.image ?? (() => liveCard(device, FIRMWARE[device], card.stableBlocks)) }),
    runDir: claim?.dir,
    snapshotDir: claim ? claim.snapshotDir : sharedSnapshotDir(binary, device),
  };
}
