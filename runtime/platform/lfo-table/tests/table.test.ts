import { buildCHarness } from '@digi/test-support/c-harness';
import { test } from 'vitest';

const M = 'runtime/platform/lfo-table';

test('the LFO wave table: set and clear under the interrupt mask, the range and the refusals (src/cf/lfo-table.c)', () => {
  buildCHarness({
    sources: [`${M}/tests/table-host.c`, `${M}/src/cf/lfo-table.c`],
    includes: [`${M}/src`],
  }).run({ timeoutMs: 10_000 });
}, 40_000);
