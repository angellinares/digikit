import { buildCHarness } from '@digi/test-support/c-harness';
import { test } from 'vitest';

const M = 'runtime/platform/plusdrive-write';

test('the adapter hash (pdw_hash.h) equals the content hash of dksample, in any piece size', () => {
  buildCHarness({
    sources: [`${M}/tests/pdw-hash-host.c`],
    includes: [`${M}/src`],
  }).run({ timeoutMs: 10_000 });
}, 40_000);
