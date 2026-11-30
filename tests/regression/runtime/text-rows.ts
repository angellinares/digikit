import { type Session, word } from '@digi/test-support';

export async function readTextRows(session: Session, address: number, count: number, width: number): Promise<string[]> {
  if (!Number.isInteger(count) || count < 0 || !Number.isInteger(width) || width <= 0 || width % 4) {
    throw new Error('route text rows require a nonnegative count and a positive word-aligned width');
  }
  const result: string[] = [];
  for (let row = 0; row < count; row++) {
    const bytes = Buffer.alloc(width);
    for (let offset = 0; offset < width; offset += 4)
      bytes.writeUInt32BE(await word(session, address + row * width + offset), offset);
    result.push(bytes.toString('latin1').split('\0')[0]!);
  }
  return result;
}
