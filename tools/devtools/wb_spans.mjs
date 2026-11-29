// The table of `wb profile spans` (wb_prof.mjs): ticks of the device's span counters as milliseconds and microseconds.

/** One row per span: `name\tcalls\ttotal ms\tmean us\tmax us`; `hz` is the tick rate. */
export function spanRows(spans, hz) {
  const us = (t) => (t * 1e6) / hz;
  return spans.map((s) => {
    const mean = s.calls > 0 ? us(s.sum_ticks) / s.calls : 0;
    return `${s.name}\t${s.calls}\t${(us(s.sum_ticks) / 1000).toFixed(3)}\t${mean.toFixed(1)}\t${us(s.max_ticks).toFixed(1)}`;
  });
}
