import { vi } from 'vitest';
import type { Session } from '../session.ts';
import { fakeSession } from './fake-session.ts';

/** A guest word reader: the word at an address, or `null`/`undefined` where nothing is mapped. */
export type GuestWords = (address: number) => number | null | undefined | Promise<number | null | undefined>;

/**
 * A session that only reads guest memory (the menu, the FX track page, the memory plan): `client.memPeek` over `words`.
 * `memPeek` is returned so a test can count the reads.
 */
export function fakeMenu(words: GuestWords): { session: Session; memPeek: ReturnType<typeof vi.fn> } {
  const memPeek = vi.fn(async (address: number) => (await words(address)) ?? null);
  return { session: fakeSession({ client: { memPeek } }), memPeek };
}
