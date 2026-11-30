import fs from 'node:fs';
import zlib from 'node:zlib';
import { type Device } from '../index.ts';
import { cardStore } from '../emulator/device-data.ts';

const HEADER = 18;
export const SECTOR = 512;
/** One settings copy: 16 sectors (sdk/sdk.toml [settings]). */
export const SETTINGS_AREA = 16 * 512;
export const SETTINGS_KEY_MAX = 47;
export const SETTINGS_VALUE_MAX = 1024;

export type SettingsEntry = [key: string, value: Buffer];
export interface SettingsRecord {
  seq: number;
  used: number;
  entries: SettingsEntry[];
}

const crcOf = (b: Buffer, used: number) => zlib.crc32(Buffer.concat([b.subarray(0, 14), b.subarray(HEADER, used)]));

const validKey = (key: Buffer) =>
  key.length >= 1 && key.length <= SETTINGS_KEY_MAX && key.every((c) => c >= 0x21 && c <= 0x7e);

/** The entries of a record of `used` bytes, or null when one overruns it, has an illegal key, or a key is there twice. */
function entriesOf(b: Buffer, used: number): SettingsEntry[] | null {
  const out: SettingsEntry[] = [];
  let at = HEADER;
  while (at < used) {
    const keyLen = b[at]!;
    const ks = at + 1;
    if (keyLen === 0 || keyLen > SETTINGS_KEY_MAX || ks + keyLen + 2 > used) return null;
    const key = b.subarray(ks, ks + keyLen);
    const valueLen = b.readUInt16BE(ks + keyLen);
    const vs = ks + keyLen + 2;
    if (valueLen > SETTINGS_VALUE_MAX || vs + valueLen > used || !validKey(key)) return null;
    const name = key.toString('latin1');
    if (out.some(([k]) => k === name)) return null;
    out.push([name, Buffer.from(b.subarray(vs, vs + valueLen))]);
    at = vs + valueLen;
  }
  return at === used ? out : null;
}

/** `'ok'`, or the first rule the record breaks: magic, version, used, crc, entry. */
export function settingsWhy(b: Buffer): string {
  if (b.length < HEADER || b.subarray(0, 4).toString('latin1') !== 'DKST') return 'magic';
  if (b.readUInt16BE(4) !== 1) return 'version';
  const used = b.readUInt32BE(10);
  if (used < HEADER || used > SETTINGS_AREA || used > b.length) return 'used';
  if (b.readUInt32BE(14) !== crcOf(b, used)) return 'crc';
  return entriesOf(b, used) ? 'ok' : 'entry';
}

/** The record, or null when it is not a valid one. */
export function decodeSettings(b: Buffer): SettingsRecord | null {
  if (settingsWhy(b) !== 'ok') return null;
  const used = b.readUInt32BE(10);
  return { seq: b.readUInt32BE(6), used, entries: entriesOf(b, used)! };
}

/** A record of the entries in order (the runtime appends a new key at the end and keeps the order of the others). */
export function encodeSettings(seq: number, entries: SettingsEntry[]): Buffer {
  const body = Buffer.concat(
    entries.map(([k, v]) => {
      const len = Buffer.alloc(2);
      len.writeUInt16BE(v.length);
      return Buffer.concat([Buffer.from([k.length]), Buffer.from(k, 'latin1'), len, v]);
    }),
  );
  const head = Buffer.alloc(14);
  head.write('DKST', 0, 'latin1');
  head.writeUInt16BE(1, 4);
  head.writeUInt32BE(seq, 6);
  head.writeUInt32BE(HEADER + body.length, 10);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(Buffer.concat([head, body])));
  return Buffer.concat([head, crc, body]);
}

/** What `seedSettingsCard` wrote: where, how many bytes, and the entries. */
export interface SeededSettings {
  card: string;
  sector: number;
  bytes: number;
  seq: number;
  entries: number;
}

/**
 * Seed settings copy A of an existing, caller-owned card whose two settings copies are empty (port of `seed_card` of efcc91f7e:tools/patchkit/pk_digikit_fxroutes.py). `entries` are the
 * key and the hex value of each setting, in the order the runtime keeps them. The result is a function of the device, the entries and the card's bytes only, so a card cache key
 * of those (`cardKey`) names it.
 */
export function seedSettingsCard(
  card: string,
  device: Device,
  entries: [key: string, valueHex: string][],
): SeededSettings {
  const pairs: SettingsEntry[] = entries.map(([key, valueHex]) => {
    if (!/^[\x21-\x7e]+$/.test(key) || !/^([0-9a-fA-F]{2})*$/.test(valueHex))
      throw new Error('entry needs an ASCII key and hexadecimal value');
    const value = Buffer.from(valueHex, 'hex');
    if (key.length > SETTINGS_KEY_MAX || value.length > SETTINGS_VALUE_MAX)
      throw new Error('entry exceeds settings key or value limits');
    return [key, value];
  });
  const record = encodeSettings(1, pairs);
  const reason = settingsWhy(record);
  if (reason !== 'ok') throw new Error(`invalid settings record: ${reason}`);
  const padded = Buffer.concat([record, Buffer.alloc((((record.length + 511) >> 9) << 9) - record.length)]);
  const store = cardStore(device);
  const area = store.setCopySectors * SECTOR;
  if (padded.length > area) throw new Error("settings record exceeds the device's copy area");
  const fd = fs.openSync(card, 'r+');
  try {
    if (fs.fstatSync(fd).size < (store.setB + store.setCopySectors) * SECTOR)
      throw new Error('card is too small for the device settings copies');
    for (const sector of [store.setA, store.setB]) {
      const copy = Buffer.alloc(area);
      fs.readSync(fd, copy, 0, area, sector * SECTOR);
      if (copy.some((b) => b !== 0)) throw new Error('card settings copies must be empty before seeding');
    }
    fs.writeSync(fd, padded, 0, padded.length, store.setA * SECTOR);
  } finally {
    fs.closeSync(fd);
  }
  return { card, sector: store.setA, bytes: padded.length, seq: 1, entries: pairs.length };
}

export const settingsMap = (rec: SettingsRecord | null) =>
  Object.fromEntries((rec?.entries ?? []).map(([k, v]) => [k, v.toString('hex')]));
