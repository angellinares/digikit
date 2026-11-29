/** The shared machine conformance matrix, also read by the native quality runner. */
import { readFileSync } from 'node:fs';
import { parse } from 'smol-toml';

interface SampleRun {
  name: string;
  note: number;
  blocks: number;
  channels?: number;
  start?: number;
  end?: number;
  play?: number;
  pitch_bound?: 'min' | 'max';
}

interface MachineBaseline {
  limits: { notes: number[]; settle: number };
  corners: { notes: number[] };
  modulation: { notes: number[]; blocks: number; seed: number; step: number; square_note: number };
  long: { note: number; blocks: number };
  retrigger: { note: number; velocities: number[]; blocks: number; interval: number };
  poly: { notes: [number, number][]; blocks: number; second_voice_block: number; max_block: number; min_block: number };
  sample: { frames: number; source_rate: number; pitch: number; play_fwd: number; runs: SampleRun[] };
}

export const MACHINE_BASELINE = parse(
  readFileSync(new URL('./machine-baseline.toml', import.meta.url), 'utf8'),
) as unknown as MachineBaseline;
