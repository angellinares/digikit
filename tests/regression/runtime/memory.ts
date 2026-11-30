import { peekedWord, wordBase, type Session } from '@digi/test-support';

/** Read-only ColdFire and DSP memory access over the control socket. */
export function memory(session: Session) {
  /** The longword at a ColdFire address; throws where it is unmapped (a silent 0 would hide a wrong address). */
  const cf = (addr: number): Promise<number> => peekedWord((at) => session.client.memPeek(at), addr);
  /** The longword at a ColdFire address, or null where it is unmapped: for a test that probes memory that may not exist. */
  const cfOrNull = (addr: number): Promise<number | null> =>
    session.client.memPeek(addr).then((v) => (v === null ? null : v >>> 0));
  async function words(addr: number, count: number): Promise<number[]> {
    const values = [];
    for (let i = 0; i < count; i++) values.push(await cf(addr + i * 4));
    return values;
  }
  async function dsp(addr: number, len: number) {
    return (await session.client.call('dsp.peek', { addr, len })) as {
      addr: number;
      len: number;
      hex: string;
      unknown: number;
    };
  }
  /** Halfword at a ColdFire address (big endian, read through the aligned word). */
  async function half(addr: number): Promise<number> {
    const word = await cf(wordBase(addr));
    return (addr & 2 ? word : word >>> 16) & 0xffff;
  }
  /** Value of stock sound parameter `index` (the mirror index, 25 + knob slot for the machine knobs) of `track` on DT2: the 16 Sound objects lie
   * inline in the kit object, track t at `*0x80004704 + 0x34 + 0x450 t` (finding 64; the pointer table at 0x8000470c holds 0 for track 0), and the
   * parameter halfwords start 0x14 into the object (finding 02). The array holds zeros until the track's first trig. */
  async function soundParam(track: number, index: number): Promise<number> {
    return half((await cf(0x80004704)) + 0x34 + 0x450 * track + 0x14 + 2 * index);
  }
  return { cf, cfOrNull, words, dsp, half, soundParam };
}
