// A `std::string` of the old copy-on-write layout (the firmware's): the member is a pointer to the characters, and the length is the u32 at pointer - 0xc.
import type { DkSession } from '@digi/dk-session';

/** Bytes before the characters that hold the length of a copy-on-write string. */
const LENGTH_BEFORE = 0xc;
/** The longest string read: the firmware's menu and dialog texts are far shorter. */
export const COW_STRING_MAX = 0x50;

export const u32 = (bytes: Uint8Array): number =>
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);

/** The text at `pointer` (latin1, at most `COW_STRING_MAX` characters); '' for a null pointer or an empty string. */
export async function readCowString(session: Pick<DkSession, 'peek'>, pointer: number): Promise<string> {
  if (!pointer) return '';
  const length = Math.min(u32(await session.peek(pointer - LENGTH_BEFORE, 4)), COW_STRING_MAX);
  if (!length) return '';
  return String.fromCharCode(...(await session.peek(pointer, length)));
}
