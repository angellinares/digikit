import { describe, expect, it } from 'vitest';
import { spanRows } from '../wb_spans.mjs';

describe('spanRows', () => {
  it('converts ticks at the device clock to total ms, mean us and max us', () => {
    // 1 MHz: a tick is a microsecond
    const rows = spanRows([{ name: 'mix', calls: 4, sum_ticks: 2000, max_ticks: 700 }], 1_000_000);
    expect(rows).toEqual(['mix\t4\t2.000\t500.0\t700.0']);
  });

  it('scales with the clock rate', () => {
    const [row] = spanRows([{ name: 'a', calls: 1, sum_ticks: 1000, max_ticks: 1000 }], 2_000_000);
    expect(row).toBe('a\t1\t0.500\t500.0\t500.0');
  });

  it('gives a mean of 0 for a span that was never called', () => {
    expect(spanRows([{ name: 'idle', calls: 0, sum_ticks: 0, max_ticks: 0 }], 1_000_000)).toEqual([
      'idle\t0\t0.000\t0.0\t0.0',
    ]);
  });

  it('keeps the order of the spans and gives no rows for none', () => {
    const spans = ['b', 'a'].map((name) => ({ name, calls: 1, sum_ticks: 1, max_ticks: 1 }));
    expect(spanRows(spans, 1e6).map((r) => r.split('\t')[0])).toEqual(['b', 'a']);
    expect(spanRows([], 1e6)).toEqual([]);
  });
});
