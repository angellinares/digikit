import { describe, expect, it } from 'vitest';
import { heavyOptions } from '../wb_heavy.mjs';

const fail = (msg) => {
  throw new Error(msg);
};

describe('heavyOptions', () => {
  it('defaults to the 64 MiB seed 1 set with nothing forced', () => {
    const o = heavyOptions({}, fail);
    expect(o.spec.totalBytes).toBe(64 << 20);
    expect(o.spec.seed).toBe(1);
    expect(o).toMatchObject({ force: false, slotOverride: undefined, discardCurrent: false });
  });

  it('takes --mib (fractions too) as bytes and --seed as is', () => {
    const o = heavyOptions({ mib: '0.5', seed: '7' }, fail);
    expect(o.spec).toMatchObject({ totalBytes: 512 * 1024, seed: 7 });
  });

  it('turns the 1-based --slot of the panel into a 0-based index', () => {
    expect(heavyOptions({ slot: '1' }, fail).slotOverride).toBe(0);
    expect(heavyOptions({ slot: '16' }, fail).slotOverride).toBe(15);
  });

  it('reads the flags only when they are exactly true', () => {
    const o = heavyOptions({ 'force-upload': true, 'discard-current': true }, fail);
    expect(o).toMatchObject({ force: true, discardCurrent: true });
    expect(heavyOptions({ 'force-upload': 'yes' }, fail).force).toBe(false);
  });

  it('refuses a size outside (0, 512], a bad seed or a non-integer slot', () => {
    for (const mib of ['0', '-1', '513', 'x']) expect(() => heavyOptions({ mib }, fail), mib).toThrow('--mib');
    expect(heavyOptions({ mib: '512' }, fail).spec.totalBytes).toBe(512 << 20);
    for (const seed of ['-1', '1.5', 'x']) expect(() => heavyOptions({ seed }, fail), seed).toThrow('--seed');
    expect(() => heavyOptions({ slot: '2.5' }, fail)).toThrow('--slot');
    expect(() => heavyOptions({ slot: 'x' }, fail)).toThrow('--slot');
  });
});
