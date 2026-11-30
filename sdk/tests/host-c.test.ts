import { buildCHarness } from '@digi/test-support/c-harness';
import { it } from 'vitest';

function runHostC(source: string, ...extra: string[]) {
  buildCHarness({ sources: [source, ...extra], includes: ['sdk/include'] }).run({ timeoutMs: 10_000 });
}

it('draws the page widgets inside their bounds', () => {
  runHostC('sdk/tests/page/widgets.c');
}, 40_000);

it('draws and clips the sample view', () => {
  runHostC('sdk/tests/sample/view.c');
}, 40_000);

it('reads and writes big-endian 32-bit fields', () => {
  runHostC('sdk/tests/core/bytes.c');
}, 40_000);

it('bounds every text helper to its buffer and formats numbers', () => {
  runHostC('sdk/tests/core/text.c', 'sdk/src/core/text.c');
}, 40_000);

it('joins, splits and names paths within the public limit', () => {
  runHostC('sdk/tests/core/path.c', 'sdk/src/core/path.c', 'sdk/src/core/text.c');
}, 40_000);
