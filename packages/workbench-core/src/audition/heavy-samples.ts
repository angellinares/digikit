/**
 * The sample set of the heavy project: synthesized audio (sines, chords, noise bursts; mono and stereo), generated from a spec, never
 * committed. One owner for the set: `heavyPlan` says which samples exist (pure), `heavyWav` makes the WAV of one. It lives in workbench-core so that `wb heavy-load` and the emulator
 * fixture (`tests/regression`, which imports `@digi/workbench-core/audition/heavy-samples.ts`) share one generator; the files on disk and the card are the fixture's.
 */

/** The source rate of the WAVs. It is the native rate, so a WAV converts without resampling and a native file's size is exact. */
export const HEAVY_RATE = 48000;

export interface HeavySpec {
  /** Bytes of PCM over the whole set (the plan stops within one frame of it). */
  totalBytes: number;
  minSeconds: number;
  maxSeconds: number;
  seed: number;
}

/** About 64 MiB of audio in clips of 0.5 to 6 s: the load of a full project's pool that the heap floor is measured against. */
export const HEAVY_DEFAULT: HeavySpec = { totalBytes: 64 << 20, minSeconds: 0.5, maxSeconds: 6, seed: 1 };

export type HeavyKind = 'sine' | 'chord' | 'noise';

export interface HeavyItem {
  /** The name of the file on the device (a WAV loses its extension): unique, sorted like the plan. */
  name: string;
  kind: HeavyKind;
  channels: 1 | 2;
  frames: number;
  /** Frequencies in Hz: one per tone; stereo detunes the right channel by a fifth. */
  tones: number[];
  /** The noise seed of a burst (the xorshift state), unused by the tonal kinds. */
  noiseSeed: number;
}

const KINDS: readonly HeavyKind[] = ['sine', 'chord', 'noise'];
const ROOTS = [110, 130.81, 146.83, 164.81, 196, 220, 261.63, 329.63];
/** Intervals of a minor-seventh chord over its root. */
const CHORD = [1, 1.189207, 1.498307, 1.781797];

/** A small deterministic generator (mulberry32): the same seed gives the same sequence on every host. */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Bytes of PCM of an item. */
export const pcmBytes = (item: Pick<HeavyItem, 'channels' | 'frames'>): number => item.frames * item.channels * 2;

/** The bytes of the WAV of an item: the 44-byte header and the PCM. */
export const wavBytes = (item: Pick<HeavyItem, 'channels' | 'frames'>): number => 44 + pcmBytes(item);

/**
 * The samples of a spec, in the order they are named. The same spec gives the same plan. The clips fill `totalBytes`; the last clip takes
 * what is left, so the PCM of the plan is `totalBytes` less at most three bytes.
 */
export function heavyPlan(spec: HeavySpec = HEAVY_DEFAULT): HeavyItem[] {
  if (!(spec.minSeconds > 0) || spec.maxSeconds < spec.minSeconds || !(spec.totalBytes > 0))
    throw new Error(`heavy spec: need 0 < minSeconds <= maxSeconds and totalBytes > 0, got ${JSON.stringify(spec)}`);
  const rnd = random(spec.seed);
  const minMono = Math.round(spec.minSeconds * HEAVY_RATE) * 2;
  const items: HeavyItem[] = [];
  let rest = spec.totalBytes;
  for (let i = 0; rest >= 4; i++) {
    const kind = KINDS[Math.floor(rnd() * KINDS.length)]!;
    const channels = rnd() < 0.5 ? 1 : 2;
    const seconds = spec.minSeconds + rnd() * (spec.maxSeconds - spec.minSeconds);
    let frames = Math.max(1, Math.round(seconds * HEAVY_RATE));
    const bytes = frames * channels * 2;
    // a tail shorter than the shortest clip is folded into this one, so no sliver of a sample is left
    if (bytes > rest || rest - bytes < minMono) frames = Math.floor(rest / (channels * 2));
    const root = ROOTS[Math.floor(rnd() * ROOTS.length)]!;
    const tones = kind === 'chord' ? CHORD.map((r) => root * r) : [root];
    const noiseSeed = Math.floor(rnd() * 0xffffffff) | 1;
    const name = `h${String(i).padStart(3, '0')}-${kind}-${channels === 1 ? 'm' : 's'}`;
    const item: HeavyItem = { name, kind, channels: channels as 1 | 2, frames, tones, noiseSeed };
    items.push(item);
    rest -= pcmBytes(item);
  }
  return items;
}

/** The sum of the PCM bytes of a plan. */
export const planBytes = (plan: readonly HeavyItem[]): number => plan.reduce((sum, item) => sum + pcmBytes(item), 0);

/** The PCM of an item, 16-bit little endian interleaved. */
function heavyPcm(item: HeavyItem): Buffer {
  const pcm = Buffer.alloc(pcmBytes(item));
  const n = item.frames;
  let noise = item.noiseSeed;
  for (let f = 0; f < n; f++) {
    // a short attack and a decay over the clip: no clicks at the ends, and the level differs along the clip
    const env = Math.min(1, f / 96) * (1 - f / n) ** (item.kind === 'noise' ? 3 : 0.5);
    for (let c = 0; c < item.channels; c++) {
      let v = 0;
      if (item.kind === 'noise') {
        noise ^= noise << 13;
        noise ^= noise >>> 17;
        noise ^= noise << 5;
        noise >>>= 0;
        v = (noise / 2147483648 - 1) * 0.6;
      } else {
        const detune = c === 1 ? 1.5 : 1;
        for (const hz of item.tones) v += Math.sin((2 * Math.PI * hz * detune * f) / HEAVY_RATE);
        v *= 0.7 / item.tones.length;
      }
      pcm.writeInt16LE(Math.round(26000 * env * v), (f * item.channels + c) * 2);
    }
  }
  return pcm;
}

/** The WAV of an item (PCM16, 48 kHz). */
export function heavyWav(item: HeavyItem): Uint8Array {
  const pcm = heavyPcm(item);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(item.channels, 22);
  h.writeUInt32LE(HEAVY_RATE, 24);
  h.writeUInt32LE(HEAVY_RATE * item.channels * 2, 28);
  h.writeUInt16LE(item.channels * 2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(pcm.length, 40);
  return Uint8Array.from(Buffer.concat([h, pcm]));
}
