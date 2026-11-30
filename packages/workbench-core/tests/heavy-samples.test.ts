import { createHash } from 'node:crypto';
import { expect, test } from 'vitest';
import {
  HEAVY_DEFAULT,
  HEAVY_RATE,
  heavyPlan,
  heavyWav,
  pcmBytes,
  planBytes,
  wavBytes,
  type HeavySpec,
} from '../src/audition/heavy-samples.ts';

const small: HeavySpec = { totalBytes: 3 << 20, minSeconds: 0.2, maxSeconds: 1.5, seed: 7 };
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

test('the same spec gives the same plan and the same bytes; another seed gives another set', () => {
  const a = heavyPlan(small);
  expect(heavyPlan({ ...small })).toEqual(a);
  const first = a[0]!;
  expect(sha(heavyWav(first))).toBe(sha(heavyWav({ ...first })));
  expect(heavyPlan({ ...small, seed: 8 })).not.toEqual(a);
  const other = heavyPlan({ ...small, seed: 8 })[0]!;
  expect(sha(heavyWav(other))).not.toBe(sha(heavyWav(first)));
});

test('the plan fills the total, within clip lengths, with unique names and every kind and channel count', () => {
  const plan = heavyPlan(small);
  expect(planBytes(plan)).toBeLessThanOrEqual(small.totalBytes);
  expect(small.totalBytes - planBytes(plan)).toBeLessThan(4);
  expect(new Set(plan.map((i) => i.name)).size).toBe(plan.length);
  expect(new Set(plan.map((i) => i.kind))).toEqual(new Set(['sine', 'chord', 'noise']));
  expect(new Set(plan.map((i) => i.channels))).toEqual(new Set([1, 2]));
  // every clip but the last is within the spec; the last may be a folded tail
  for (const item of plan.slice(0, -1)) {
    expect(item.frames / HEAVY_RATE).toBeGreaterThanOrEqual(small.minSeconds - 1e-3);
    expect(item.frames / HEAVY_RATE).toBeLessThanOrEqual(small.maxSeconds + 1e-3);
  }
  expect(plan.at(-1)!.frames / HEAVY_RATE).toBeLessThanOrEqual(small.maxSeconds + small.minSeconds);
});

test('the default set is between 50 and 100 MB of clips of several seconds', () => {
  const plan = heavyPlan(HEAVY_DEFAULT);
  expect(planBytes(plan)).toBeGreaterThanOrEqual(50e6);
  expect(planBytes(plan)).toBeLessThanOrEqual(100e6);
  expect(Math.max(...plan.map((i) => i.frames / HEAVY_RATE))).toBeGreaterThan(3);
});

test('a WAV has the size its item says and a well formed PCM16 header; its audio is not silent and does not clip', () => {
  for (const item of heavyPlan(small).slice(0, 6)) {
    const wav = Buffer.from(heavyWav(item));
    expect(wav.length).toBe(wavBytes(item));
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(wav.readUInt32LE(4)).toBe(36 + pcmBytes(item));
    expect(wav.readUInt16LE(22)).toBe(item.channels);
    expect(wav.readUInt32LE(24)).toBe(HEAVY_RATE);
    expect(wav.readUInt32LE(40)).toBe(pcmBytes(item));
    let peak = 0;
    for (let at = 44; at < wav.length; at += 2) peak = Math.max(peak, Math.abs(wav.readInt16LE(at)));
    expect(peak, item.name).toBeGreaterThan(2000);
    expect(peak, item.name).toBeLessThan(32767);
  }
});

test('a spec that cannot make a clip is refused', () => {
  expect(() => heavyPlan({ ...small, minSeconds: 2, maxSeconds: 1 })).toThrow(/heavy spec/);
});
