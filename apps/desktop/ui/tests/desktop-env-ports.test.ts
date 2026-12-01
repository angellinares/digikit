import { expect, test, vi } from 'vitest';
import type { UsbPortAddresses } from '@digi/dk-session';
import { portsOfStatus } from '../src/desktop-env';

const ports = { table: 1 } as unknown as UsbPortAddresses;

test('the bulk link ports come from the firmware the status nests under cf', async () => {
  const lookup = vi.fn(async () => ports);
  expect(await portsOfStatus({ cf: { device: 'fake-device', version: '1.12', ready: true } }, lookup)).toBe(ports);
  expect(lookup).toHaveBeenCalledWith('fake-device', '1.12');
});

test('a status without firmware has no bulk link and asks for no port file', async () => {
  const lookup = vi.fn(async () => ports);
  expect(await portsOfStatus({}, lookup)).toBeUndefined();
  expect(lookup).not.toHaveBeenCalled();
});
