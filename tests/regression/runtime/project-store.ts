import { type DkSession } from '@digi/dk-session';
import { READ_MAX } from '@digi/dk-session/gen_proto';
import { ProtocolRun } from './project-log.ts';

/** The FNV-1a (32 bits) of a module id, the `id_hash` of PROJECT_MODULE (`name_hash` of the SDK). */
export function idHash(id: string): number {
  let h = 0x811c9dc5;
  for (const b of Buffer.from(id)) h = Math.imul(h ^ b, 0x01000193) >>> 0;
  return h;
}

/** The paths of the store below `projects/` (the files of the slots and `projects/archive/`). */
export const projectPaths = async (usb: ProtocolRun): Promise<string[]> =>
  (await usb((dk) => dk.list('projects/'))).map((e) => e.path);

/** The store path of the file of the firmware `slot` (0 to 127) among `paths`, or undefined. The file number is the menu number, slot + 1, as 3 digits: `projects/<number>-<name>.dkp`. */
export const slotFile = (paths: string[], slot: number): string | undefined =>
  paths.find((p) => p.startsWith(`projects/${String(slot + 1).padStart(3, '0')}-`) && p.endsWith('.dkp'));

/** A whole store file, read in pieces of `READ_MAX`. */
export async function readStoreFile(dk: Pick<DkSession, 'read'>, path: string): Promise<Buffer> {
  let out = Buffer.alloc(0);
  for (;;) {
    const r = await dk.read(path, out.length, READ_MAX);
    out = Buffer.concat([out, r.bytes]);
    if (out.length >= r.size || r.bytes.length === 0) return out.subarray(0, r.size);
  }
}

/** The fields of the header of a `.dkp` (docs/design/digikit-project.md section 4) and its sections (offset 42 to `used`). */
export function dkpOf(file: Buffer) {
  const used = file.readUInt32BE(34);
  const nameLen = file[9]!;
  return {
    slot: file[8]!,
    name: file.subarray(10, 10 + nameLen).toString('latin1'),
    stamp: file.readUInt32BE(26),
    counter: file.readUInt32BE(30),
    used,
    sections: file.subarray(42, used),
  };
}
