// The heavy sample set sent to the device's sample store: each WAV of `heavyPlan` converted by the backend and put into one folder. A file the device already holds
// with the same name, size and content hash (`sameOnDevice`, read from one listing) is skipped unless `force` is set; the result counts both. Files go with the batch
// commit when the backend has one (usb-fast: the device names them in one table commit). The link (bulk or SysEx) is the backend's; it is read, not chosen, here.
// There is no per-file read-back: the bulk END of the device checks its own hash, and this is a load test, not a transfer test (`wb samples put` verifies).
import type { SamplesBackend } from '@digi/dk-session/samples';
import { heavyPlan, heavyWav, type HeavySpec } from './heavy-samples.ts';

export interface HeavyUploadResult {
  folder: string;
  files: number;
  /** Files sent / files the device already held identically (`uploaded + skipped === files`). */
  uploaded: number;
  skipped: number;
  /** Bytes the backend counted over the files sent. */
  bytes: number;
  /** `bulk` or `sysex`, as the backend ended up. */
  link: string;
}

type UploadBackend = Pick<
  SamplesBackend,
  'prepare' | 'sizeOf' | 'list' | 'mkdir' | 'put' | 'commit' | 'bulkState' | 'sameOnDevice'
>;

export interface HeavyUploadDeps {
  backend: UploadBackend;
  spec: HeavySpec;
  folder: string;
  /** Send every file, even those the device holds identically. */
  force?: boolean;
  /** After each file: the caller collects heap samples and reports progress. */
  onFile?: (index: number, total: number, name: string) => Promise<void>;
}

export async function uploadHeavySet({
  backend,
  spec,
  folder,
  force = false,
  onFile,
}: HeavyUploadDeps): Promise<HeavyUploadResult> {
  const plan = heavyPlan(spec);
  if (folder) await backend.mkdir(folder);
  const listing = await backend.list(folder);
  const names = new Set(listing.filter((entry) => entry.kind === 'file').map((entry) => entry.name));
  let bytes = 0;
  let held = 0;
  let skipped = 0;
  for (const [index, item] of plan.entries()) {
    const prepared = backend.prepare(`${item.name}.wav`, heavyWav(item));
    if (!force && backend.sameOnDevice(prepared, listing)) {
      skipped++;
      await onFile?.(index + 1, plan.length, item.name);
      continue;
    }
    const result = await backend.put(folder, prepared, undefined, {
      exists: names.has(prepared.name),
      folderReady: true,
      defer: backend.commit !== undefined,
    });
    names.add(prepared.name);
    bytes += backend.sizeOf(prepared);
    if (result && result.pending > 0) held++;
    await onFile?.(index + 1, plan.length, item.name);
  }
  if (held > 0 && backend.commit) {
    const left = await backend.commit();
    if (left > 0) throw new Error(`${left} files are still held back on the device: not confirmed`);
  }
  return {
    folder,
    files: plan.length,
    uploaded: plan.length - skipped,
    skipped,
    bytes,
    link: backend.bulkState === 'bulk' ? 'bulk' : 'sysex',
  };
}
