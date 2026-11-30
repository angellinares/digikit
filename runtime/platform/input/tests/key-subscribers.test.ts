import { buildCHarness } from '@digi/test-support/c-harness';
import { test } from 'vitest';

const M = 'runtime/platform/input';

test('the key subscribers: slots, refusals, the walk order and the first consumer (src/cf/key_subscribers.c)', () => {
  buildCHarness({
    sources: [`${M}/tests/key-subscribers-host.c`, `${M}/src/cf/key_subscribers.c`],
    includes: [`${M}/src`],
  }).run({ timeoutMs: 10_000 });
}, 40_000);
