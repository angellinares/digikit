// Panel key and encoder names of a device. Key names resolve through the device's key table (`devices/<stem>-leds.toml`, read by
// `@digi/devices`), the same table the Workbench faceplate uses: a name is a key label or an alias of that device.
import { registry } from '@digi/devices/node';
import { normalizeKeyName } from '@digi/devices';

/**
 * Encoder rotation codes: ENC A..H are 1..8 and LEVEL is 9 on every panel with the eight-encoder layout (`[panel] encoders`
 * of the device file is the count). They are no keys, so the key table does not hold them.
 */
function encoderCode(name: string): number | undefined {
  const norm = normalizeKeyName(name);
  if (norm === 'LEVEL') return 9;
  const letter = /^ENC ([A-H])$/.exec(norm)?.[1];
  return letter === undefined ? undefined : letter.charCodeAt(0) - 64;
}

/** The wire code of a key of `device`: a label or alias of its key table, or a code. */
export function button(name: string | number, device: string): number {
  return typeof name === 'number' ? name : registry().get(device).panelKeys.code(name);
}

export function encoder(name: string | number): number {
  const code = typeof name === 'number' ? name : encoderCode(name);
  if (code === undefined) throw new Error(`unknown encoder ${JSON.stringify(name)}`);
  return code;
}
