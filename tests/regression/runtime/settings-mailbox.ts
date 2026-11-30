import { deviceError, type DkSession } from '@digi/dk-session';
import { CMD, READ_MAX } from '@digi/dk-session/gen_proto';
import { type Session, word } from '@digi/test-support';
import { expect } from 'vitest';
import { postRaw } from './guest-mailbox.ts';
import { readSectors } from './card-record.ts';
import { planSymbol, type RuntimePlan } from './runtime-plan.ts';

const CMD_SETTINGS = { PUT: 9, GET: 10, REMOVE: 11 };
const MB_ARG = 12;
export const E_SET_KEY = -66;
export const E_SET_NOKEY = -68;
export const E_SET_OFF = -70;

/** The mailbox test commands CMD_SETTINGS_PUT, _GET and _REMOVE (argument: u8 key_len, key, u8 value_len, value). */
export function settingsMailbox(session: Session, plan: RuntimePlan) {
  const arg = (key: string, value: Buffer = Buffer.alloc(0)) =>
    Buffer.concat([Buffer.from([key.length]), Buffer.from(key), Buffer.from([value.length]), value]);
  return {
    put: (key: string, value: Buffer) => postRaw(session, plan, CMD_SETTINGS.PUT, arg(key, value)),
    remove: (key: string) => postRaw(session, plan, CMD_SETTINGS.REMOVE, arg(key)),
    /** (the result, the value): the runtime answers the value's length and leaves the bytes at the start of the mailbox argument. */
    async get(key: string): Promise<[number, Buffer]> {
      const n = await postRaw(session, plan, CMD_SETTINGS.GET, arg(key));
      if (n <= 0) return [n, Buffer.alloc(0)];
      const mb = planSymbol(plan, 'DKRT_MAILBOX');
      const bytes = Buffer.alloc((n + 3) & ~3);
      for (let i = 0; i < bytes.length; i += 4) bytes.writeUInt32BE(await word(session, mb + MB_ARG + i), i);
      return [n, bytes.subarray(0, n)];
    },
  };
}

/** SETTINGS (read only) in pieces of 768 bytes: the flags (bit 0: changes the card does not hold yet), the card's current copy (0 A, 1 B, 2 none), its seq and the record bytes. Throws a DkError with the device status. */
export async function settingsRecord(dk: Pick<DkSession, 'request'>) {
  let raw = Buffer.alloc(0);
  let total: number | null = null;
  let head = { flags: 0, copy: 2, seq: 0 };
  while (total === null || raw.length < total) {
    const body = Buffer.alloc(6);
    body.writeUInt32BE(raw.length, 0);
    body.writeUInt16BE(READ_MAX, 4);
    const reply = await dk.request(CMD.SETTINGS, body);
    if (reply.status !== 0) throw deviceError('SETTINGS', reply.status, reply.body);
    const b = Buffer.from(reply.body);
    if (b.length <= 10) throw new Error('SETTINGS: malformed or empty reply');
    const piece = { flags: b[0]!, copy: b[1]!, seq: b.readUInt32BE(2) };
    total ??= b.readUInt32BE(6);
    if (raw.length === 0) head = piece;
    else expect(piece, 'the record did not change while it was read').toEqual(head);
    raw = Buffer.concat([raw, b.subarray(10)]);
  }
  return { ...head, raw };
}

/** One sector of a card file, zero padded past its end. */
export const sectorOf = (card: string, sector: number) => readSectors(card, sector, 1);
