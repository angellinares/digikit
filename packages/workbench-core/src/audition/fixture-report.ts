import type { EffectTake } from './capture.ts';
import { TARGET_TAKES, type TargetTake } from './target-scenario.ts';

type RecordedTake = Pick<EffectTake, 'pcm' | 'sampleRate'>;

export interface FixtureTakeFile {
  name: TargetTake;
  /** The file the report names for this take. */
  file: string;
  sampleRate: number;
  pcm: ArrayBuffer;
}

/** A target test result as its files: the report text with each take replaced by its file name and frame count, and the takes' PCM. */
export function shapeTargetReport<T extends { takes?: Partial<Record<TargetTake, RecordedTake>> }>(result: T) {
  const { takes, ...report } = result;
  const files: FixtureTakeFile[] = [];
  const artifacts: Record<string, object> = {};
  for (const name of TARGET_TAKES) {
    const take = takes?.[name];
    if (!take) continue;
    const { pcm, ...metadata } = take;
    const file = name + '.wav';
    files.push({ name, file, sampleRate: take.sampleRate, pcm });
    artifacts[name] = { ...metadata, file, frames: pcm.byteLength / 8 };
  }
  return { files, json: JSON.stringify({ ...report, takes: artifacts }, null, 2) + '\n' };
}
