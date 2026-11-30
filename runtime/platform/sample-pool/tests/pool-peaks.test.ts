// Worker-built overviews preserve channel extrema and bounded output (src/cf/pool_peaks.h). The checks are asserts in pool-peaks-host.c.
import { buildCHarness } from '@digi/test-support/c-harness';
import { test } from 'vitest';

const POOL = 'runtime/platform/sample-pool';

test('peak bins: stereo chunk boundaries and capacity', () => {
  buildCHarness({ sources: [`${POOL}/tests/pool-peaks-host.c`], includes: [`${POOL}/src`], std: 'c99' }).run();
}, 60_000);
