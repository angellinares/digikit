import { buildCHarness } from '@digi/test-support/c-harness';
import { test } from 'vitest';

const M = 'runtime/platform/sample-pool';

test('spp_window_feed puts every frame in exactly one column, in any chunking and from any first frame', () => {
  buildCHarness({
    sources: [`${M}/tests/window-host.c`],
    includes: [`${M}/src`],
  }).run({ timeoutMs: 10_000 });
}, 40_000);
