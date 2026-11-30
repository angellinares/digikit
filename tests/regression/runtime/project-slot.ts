import fs from 'node:fs';
import { type Device, type Session, word } from '@digi/test-support';
import { readSectors } from './card-record.ts';
import { TRACK_OBJ_WORD } from './device-data.ts';
import { overlayRecords } from './write-safety.ts';
import { SECTOR } from './settings-record.ts';

export const SLOT0 = 0x58000;
const SLOT_SECTORS = 0x8000;
/** soundStorage_v3: magic, version 3. */
const SOUND_HEAD = Buffer.from('beefbace00000003', 'hex');
/** The one word of the slot that the first save of a project sets differently from every later save (finding 39): offset 0x18, 4 bytes. */
export const STAMP: [number, number][] = [[0x18, 4]];
/** The machine type byte of a sound record (DT2 0xd2, DN2 0xf4). */
export const typeAt = (device: Device) => (device === 'dt2' ? 0xd2 : 0xf4);
export { TRACK_OBJ_WORD };

/** The project-slot sectors of an overlay file, with the bytes the guest wrote laid over zeros. */
export function slotSectors(overlayFile: string): Map<number, Buffer> {
  const out = new Map<number, Buffer>();
  for (const { sector, mask, data } of overlayRecords(fs.readFileSync(overlayFile))) {
    if (sector < SLOT0 || sector >= SLOT0 + 128 * SLOT_SECTORS) continue;
    const buf = Buffer.alloc(SECTOR);
    for (let i = 0; i < SECTOR; i++) if (mask[i >> 3]! & (1 << (i & 7))) buf[i] = data[i]!;
    out.set(sector, buf);
  }
  return out;
}

/** The sectors `touched` of the card, with the optional `overlay` blob (a session's writes) laid over it. */
export const slotImage = (card: string, touched: Iterable<number>, overlay?: Buffer) =>
  new Map([...touched].sort((a, b) => a - b).map((s) => [s, readSectors(card, s, 1, overlay)] as const));

/** (byte offset of the record, machine type) for each sound record in the written sectors (runs of adjacent sectors are joined). */
export function soundRecords(blob: Map<number, Buffer>, at: number): [number, number][] {
  const out: [number, number][] = [];
  let run: number[] = [];
  const flush = () => {
    const data = Buffer.concat(run.map((k) => blob.get(k)!));
    for (let i = data.indexOf(SOUND_HEAD); i >= 0; i = data.indexOf(SOUND_HEAD, i + 1))
      if (i + at < data.length) out.push([run[0]! * SECTOR + i, data[i + at]!]);
  };
  for (const s of [...blob.keys()].sort((a, b) => a - b)) {
    if (run.length && s !== run.at(-1)! + 1) {
      flush();
      run = [];
    }
    run.push(s);
  }
  if (run.length) flush();
  return out;
}

/** The part of the project slot a byte offset (from the slot start) falls in (finding 02). */
function regionOf(offset: number, device: Device): string {
  const kit = 0x200 + 128 * 0x15c00;
  const pool = device === 'dt2' ? 0xda5a04 : 0xc4b004 - 130 * 0x167;
  return offset < 0x200 ? 'header' : offset < kit ? 'pattern' : offset < pool ? 'kit' : 'pool';
}

/** Compare two slot images sector by sector: the sectors only one has and the bytes that differ, by region. `ignore`: byte ranges of the first slot that are left out. */
export function diffSlot(
  a: Map<number, Buffer>,
  b: Map<number, Buffer>,
  device: Device,
  ignore: [number, number][] = [],
) {
  const onlyFirst = [...a.keys()].filter((s) => !b.has(s));
  const onlySecond = [...b.keys()].filter((s) => !a.has(s));
  const skip = new Set(ignore.flatMap(([off, n]) => Array.from({ length: n }, (_, i) => SLOT0 * SECTOR + off + i)));
  const regions: Record<string, number> = {};
  for (const s of [...a.keys()].filter((k) => b.has(k)).sort((x, y) => x - y)) {
    const x = a.get(s)!;
    const y = b.get(s)!;
    let n = 0;
    for (let i = 0; i < SECTOR; i++) if (x[i] !== y[i] && !skip.has(s * SECTOR + i)) n++;
    if (n) {
      const region = regionOf(((s - SLOT0) % SLOT_SECTORS) * SECTOR, device);
      regions[region] = (regions[region] ?? 0) + n;
    }
  }
  return {
    onlyFirst: onlyFirst.length,
    onlySecond: onlySecond.length,
    differBytes: regions,
    equal: !onlyFirst.length && !onlySecond.length && !Object.keys(regions).length,
  };
}

/** (offset in pattern 0, byte of A, byte of B) for the bytes that differ in the first pattern record of slot 0 (16 tracks of trig, p-lock and sound-lock data). */
export function pattern0Changes(
  a: Map<number, Buffer>,
  b: Map<number, Buffer>,
  n = 0x15c00,
): [number, number, number][] {
  const out: [number, number, number][] = [];
  for (let k = 0; k < Math.floor(n / SECTOR) + 1; k++) {
    const sec = SLOT0 + Math.floor((0x200 + k * SECTOR) / SECTOR);
    const x = a.get(sec) ?? Buffer.alloc(SECTOR);
    const y = b.get(sec) ?? Buffer.alloc(SECTOR);
    for (let i = 0; i < SECTOR; i++)
      if (x[i] !== y[i]) out.push([sec * SECTOR - SLOT0 * SECTOR + i - 0x200, x[i]!, y[i]!]);
  }
  return out.filter((o) => o[0] < n);
}

/** The overlay files of the four turns of the track SEND lock leg (`lockCheck`). */
export type LockOverlays = Record<'base' | 'none' | 'amount' | 'send', string>;

/**
 * The project-byte oracles of the track SEND lock turns (port of `lock_check` of efcc91f7e:tools/patchkit/pk_digikit_fxroute.py): the project-slot sectors the four overlays touch, each read
 * from `card` with its overlay laid over it, then how many bytes of pattern 0 the trig and the held send turn changed and where the amount turn differs from the send turn.
 */
export function lockCheck(device: Device, card: string, overlays: LockOverlays) {
  const blobs = Object.fromEntries(Object.entries(overlays).map(([name, file]) => [name, fs.readFileSync(file)]));
  const touched = new Set<number>();
  for (const file of Object.values(overlays)) for (const sector of slotSectors(file).keys()) touched.add(sector);
  const image = (name: keyof LockOverlays) => slotImage(card, touched, blobs[name]);
  return {
    trig_changed_bytes: pattern0Changes(image('base'), image('none')).length,
    send_changed_bytes: pattern0Changes(image('none'), image('send')).length,
    amount_diff: diffSlot(image('send'), image('amount'), device, STAMP),
  };
}

/** The machine type byte of a DT2 track's sound. */
export async function trackType(session: Session, track: number): Promise<number> {
  return ((await word(session, TRACK_OBJ_WORD + 0x450 * (track - 1))) >>> 8) & 0xff;
}
