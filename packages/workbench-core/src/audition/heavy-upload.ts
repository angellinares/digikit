// The heavy sample set sent to the device's sample store: each WAV of `heavyPlan` converted by the backend and put into one folder. Files go with the batch
// commit when the backend has one (usb-fast: the device names them in one table commit). The link (bulk or SysEx) is the backend's; it is read, not chosen, here.
// There is no per-file read-back: the bulk END of the device checks its own hash, and this is a load test, not a transfer test (`wb samples put` verifies).
import type { SamplesBackend } from '@digi/dk-session/samples';
import { heavyPlan, heavyWav, type HeavySpec } from './heavy-samples.ts';

export interface HeavyUploadResult {
  folder: string;
  files: number;
  /** Bytes the backend counted over all files. */
  bytes: number;
  /** `bulk` or `sysex`, as the backend ended up. */
  link: string;
}

type UploadBackend = Pick<SamplesBackend, 'prepare' | 'sizeOf' | 'list' | 'mkdir' | 'put' | 'commit' | 'bulkState'>;

export interface HeavyUploadDeps {
  backend: UploadBackend;
  spec: HeavySpec;
  folder: string;
  /** After each file: the caller collects heap samples and reports progress. */
  onFile?: (index: number, total: number, name: string) => Promise<void>;
}

export async function uploadHeavySet({ backend, spec, folder, onFile }: HeavyUploadDeps): Promise<HeavyUploadResult> {
  const plan = heavyPlan(spec);
  if (folder) await backend.mkdir(folder);
  const names = new Set(
    (await backend.list(folder)).filter((entry) => entry.kind === 'file').map((entry) => entry.name),
  );
  let bytes = 0;
  let held = 0;
  for (const [index, item] of plan.entries()) {
    const prepared = backend.prepare(`${item.name}.wav`, heavyWav(item));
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
  return { folder, files: plan.length, bytes, link: backend.bulkState === 'bulk' ? 'bulk' : 'sysex' };
}
