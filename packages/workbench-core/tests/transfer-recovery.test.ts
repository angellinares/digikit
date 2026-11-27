import { expect, test } from 'vitest';
import type { ServiceRefusal } from '../src/modules/services.ts';
import { serviceRefusalRecovery, serviceRefusalText } from '../src/transfer/transfer-core.ts';

test.each([
  { module: 'machine', service: 'port', kind: 'no-port' },
  { module: 'machine', service: 'port', kind: 'no-port', fw: '0123456789abcdef' },
  { module: 'machine', service: 'machines', kind: 'fingerprint' },
  { module: 'machine', service: 'runtime', kind: 'version' },
] satisfies ServiceRefusal[])('offers recovery for $kind on the selected target', (refusal) => {
  expect(serviceRefusalRecovery([refusal], 'emulator')).toMatchObject({
    action: 'emulator',
    label: 'Open Emulator',
    hint: expect.stringMatching(/Boot with runtime.*Reload.*saved session.*close it.*matching stock firmware/),
  });
  expect(serviceRefusalRecovery([refusal], 'midi')).toMatchObject({
    action: 'flash',
    label: 'Flash',
  });
  expect(serviceRefusalRecovery([refusal], 'none')).toBeUndefined();
  expect(serviceRefusalText(refusal)).not.toMatch(/flash/i);
});

test('missing services unrelated to the firmware do not offer a reboot or flash', () => {
  const refusal = { module: 'machine', service: 'machines', kind: 'missing' } as const;
  expect(serviceRefusalRecovery([refusal], 'emulator')).toBeUndefined();
  expect(serviceRefusalRecovery([refusal], 'midi')).toBeUndefined();
});
