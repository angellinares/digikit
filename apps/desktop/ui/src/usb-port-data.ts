/// <reference types="vite/client" />
// The port files (ports/<device>-<version>.toml) as text, loaded on demand: the emulator bulk link reads its USB port table addresses of the
// connected firmware from them (the app has no checkout at run time).
import { usbPortAddresses, type UsbPortAddresses } from '@digi/dk-session';
import { parse } from 'smol-toml';

const files = import.meta.glob('../../../../ports/*.toml', { query: '?raw', import: 'default' }) as Record<
  string,
  () => Promise<string>
>;

/** The USB port table addresses of the firmware `device` `version` runs, or undefined when there is no port file of it. */
export async function portAddressesOf(device: string, version: string): Promise<UsbPortAddresses | undefined> {
  const load = files[`../../../../ports/${device}-${version}.toml`];
  if (!load) return undefined;
  const port = parse(await load()) as { anchor?: { name: string; addr?: number; src?: number }[] };
  return usbPortAddresses(port.anchor ?? []);
}
