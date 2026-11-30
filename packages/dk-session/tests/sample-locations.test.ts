import { describe, expect, test } from 'vitest';
import { sampleLocations } from '../src/sample-locations.ts';

const info = (over: { card_read_only?: boolean; card_state?: number } = {}) => ({
  card_read_only: false,
  card_state: 0,
  ...over,
});

describe('sampleLocations', () => {
  test('a single-location device offers that location', () => {
    expect(sampleLocations(['stock-rpc'], null)).toMatchObject([
      { kind: 'stock-rpc', label: '+Drive Samples', apply: 'live' },
    ]);
    expect(sampleLocations(['digikit'], info())).toMatchObject([{ kind: 'digikit', apply: 'live', readOnly: false }]);
  });

  test('a slot device lists its slots first and the pool only with the runtime', () => {
    const kinds = ['stock-slots', 'digikit'] as const;
    expect(sampleLocations(kinds, null, 'restart')).toMatchObject([{ kind: 'stock-slots', apply: 'restart' }]);
    const both = sampleLocations(kinds, info(), 'restart');
    expect(both.map((l) => l.kind)).toEqual(['stock-slots', 'digikit']);
    expect(both[1]).toMatchObject({ apply: 'live' });
    expect(both[1]?.description).toMatch(/Sample Slots/);
  });

  test('the pool is read-only or unavailable from the card state', () => {
    const kinds = ['stock-slots', 'digikit'] as const;
    expect(sampleLocations(kinds, info({ card_read_only: true }))[1]).toMatchObject({ readOnly: true });
    expect(sampleLocations(kinds, info({ card_state: 5 }))[1]?.unavailable).toMatch(/too small/);
    expect(sampleLocations(['digikit'], null)[0]?.unavailable).toMatch(/runtime is required/);
  });
});
