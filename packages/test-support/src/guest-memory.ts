import { withinRuntimeDeadline, type Session } from './session.ts';

/** `length` bytes of guest memory from `addr` (the emulator: `mem.cf.peek`; a device: `DkSession.peek`); throws where it is unmapped. */
export type ReadMemory = (addr: number, length: number) => Promise<Uint8Array>;

/** One guest longword, or null where it is unmapped (the shape of `client.memPeek`). */
export type PeekWord = (addr: number) => Promise<number | null>;

/** The word-aligned address at or below ADDRESS, unsigned: `& ~3` alone is a signed 32-bit result, negative from 0x80000000 up (the DN2 voice words). */
export const wordBase = (address: number): number => (address & ~3) >>> 0;

/** The calls of a test on a running session: each ends within 30 s of wall time or throws. */
export const bounded = <T>(operation: () => Promise<T>) => withinRuntimeDeadline(Date.now() + 30_000, operation);

/** One unsigned guest word from `peek`; throws when it is unmapped. */
export async function peekedWord(peek: PeekWord, address: number): Promise<number> {
  const value = await peek(address);
  if (value === null) throw new Error(`guest address 0x${address.toString(16)} is not mapped`);
  return value >>> 0;
}

/** One big-endian guest word of `read`'s bytes. */
export const readWord = (read: ReadMemory) => async (address: number) => {
  const b = await read(address, 4);
  return new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(0);
};

/** One CF word of the guest at `address` (a running session, bounded); throws when it is unmapped. */
export const word = (session: Pick<Session, 'client'>, address: number): Promise<number> =>
  bounded(() => peekedWord((at) => session.client.memPeek(at), address));
