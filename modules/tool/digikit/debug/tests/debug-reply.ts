import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'smol-toml';

/**
 * Reads the big-endian fields of a reply: `unpack('4B3I', bytes)` takes four bytes then three words. The letters are B (u8), H (u16), I (u32),
 * i (i32) and Q (u64, as a number: the values of these tests stay below 2^53). A count before a letter repeats it.
 */
export function unpack(format: string, bytes: Buffer, offset = 0): number[] {
  const out: number[] = [];
  let at = offset;
  for (const [, count, letter] of format.matchAll(/(\d*)([BHIiQ])/g)) {
    for (let n = 0; n < Number(count || 1); n++) {
      const [value, size] = field(bytes, at, letter!);
      out.push(value);
      at += size;
    }
  }
  return out;
}

function field(bytes: Buffer, at: number, letter: string): [number, number] {
  if (letter === 'B') return [bytes.readUInt8(at), 1];
  if (letter === 'H') return [bytes.readUInt16BE(at), 2];
  if (letter === 'I') return [bytes.readUInt32BE(at), 4];
  if (letter === 'i') return [bytes.readInt32BE(at), 4];
  return [Number(bytes.readBigUInt64BE(at)), 8];
}

/** The bytes of a `reply N hex` line. */
export const replyBytes = (reply: string): Buffer => Buffer.from(reply.split(/\s+/)[2] ?? '', 'hex');

/** The number a log kind has in sdk/sdk.toml. */
export function logKind(name: string): number {
  const sdk = parse(fs.readFileSync(path.join(import.meta.dirname, '../../../../../sdk/sdk.toml'), 'utf8')) as {
    log: { kind: { id: number; name: string }[] };
  };
  const kind = sdk.log.kind.find((k) => k.name === name);
  if (!kind) throw new Error(`no log kind ${name}`);
  return kind.id;
}

export type LogEvent = number[];

/** A LOG reply: the oldest and newest sequence numbers and the events (seq, clock, kind, flags, a, b, c, d, e). */
export function log(reply: string): { oldest: number; newest: number; events: LogEvent[] } {
  const raw = replyBytes(reply);
  const [oldest = 0, newest = 0, n = 0] = unpack('IIB', raw);
  const events = Array.from({ length: n }, (_, i) => unpack('IIHH5I', raw, 9 + 32 * i));
  return { oldest, newest, events };
}

export const ERR = 0x0001;
export const WARN = 1 << 1;
export const INFO = 2 << 1;
export const DEBUG = 3 << 1;
export const TRACE = 4 << 1;

export const ev = (kind: number, flags: number, a = 0) => `ev ${kind} ${flags.toString(16)} ${a}`;
