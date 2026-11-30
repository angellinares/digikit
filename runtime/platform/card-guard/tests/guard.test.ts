import { buildCHarness } from '@digi/test-support/c-harness';
import { test } from 'vitest';

const M = 'runtime/platform/card-guard';

test('the card guard: allow-list check, writer classes, boundaries, erase and counters (src/cf/guard.h, guard.c)', () => {
  buildCHarness({
    sources: [`${M}/tests/guard-host.c`, `${M}/src/cf/guard.c`],
    includes: [`${M}/src`],
  }).run({ timeoutMs: 10_000 });
}, 40_000);
