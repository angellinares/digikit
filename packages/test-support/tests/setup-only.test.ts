import assert from 'node:assert/strict';
import { test } from 'vitest';
import { isSetupOnlyStop, refuseUncoveredStart, setupOnly, SetupOnlyStop } from '../src/rig/setup-only.ts';

test('setup-only mode is on only for DIGI_READ_AUDIT_SETUP_ONLY=1', () => {
  assert.equal(setupOnly({ DIGI_READ_AUDIT_SETUP_ONLY: '1' }), true);
  assert.equal(setupOnly({ DIGI_READ_AUDIT_SETUP_ONLY: '0' }), false);
  assert.equal(setupOnly({}), false);
});

test('a start outside the rig is refused in setup-only mode and names the gap', () => {
  assert.throws(() => refuseUncoveredStart({ DIGI_READ_AUDIT_SETUP_ONLY: '1' }), /outside the rig.*not covered/);
  refuseUncoveredStart({});
});

test('the stop is recognised and carries the skip note', () => {
  const stop = new SetupOnlyStop('scope');
  assert.equal(isSetupOnlyStop(stop), true);
  assert.equal(isSetupOnlyStop(new Error('x')), false);
  assert.match(stop.message, /no daemon started/);
});
