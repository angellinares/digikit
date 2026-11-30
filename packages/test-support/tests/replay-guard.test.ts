import assert from 'node:assert/strict';
import { test } from 'vitest';
import { refuseLiveStartUnderReplay } from '../src/replay-guard.ts';

test('a live session start with DIGI_REPLAY set fails and names the variable, the session kind and the doc section', () => {
  assert.throws(
    () => refuseLiveStartUnderReplay({ device: 'unit-a', dsp: 'sharc', runtime: {} }, { DIGI_REPLAY: '/t/x.ndjson' }),
    (error: Error) =>
      error.message.includes('DIGI_REPLAY=/t/x.ndjson') &&
      error.message.includes('patched runtime session on unit-a (dsp sharc)') &&
      error.message.includes('"Semantic traces"'),
  );
  assert.throws(
    () => refuseLiveStartUnderReplay({ device: 'unit-b' }, { DIGI_REPLAY: 'x' }),
    /stock firmware session on unit-b/,
  );
});

test('without DIGI_REPLAY a session start is not refused', () => {
  refuseLiveStartUnderReplay({ device: 'unit-a' }, {});
  refuseLiveStartUnderReplay({ device: 'unit-a' }, { DIGI_REPLAY: '' });
});
