import fs from 'node:fs';
import path from 'node:path';
import { repoRoot, type Device, type Session } from '@digi/test-support';
import { parse } from 'smol-toml';
import { portAnchorAddress } from './device-data.ts';
import { word } from './guest-access.ts';
import { planSymbol, type RuntimePlan } from './runtime-plan.ts';

/** The layout of the runtime's own memory (runtime/core/memory.toml, the one source the runtime, patchkit and these tests read). */
export interface MemoryLayout {
  guard_bytes: number;
  cell: Record<'arena_base' | 'arena_len' | 'package_base' | 'package_len' | 'broken' | 'bytes', number>;
}

export const memoryLayout = (): MemoryLayout =>
  parse(fs.readFileSync(path.join(repoRoot(), 'runtime/core/memory.toml'), 'utf8')) as unknown as MemoryLayout;

/** What the runtime published in `DKRT_MEM` after its boot claim: where its arena and its package block are (device addresses and byte counts), whatever source they came from. */
export interface MemoryCell {
  arenaBase: number;
  arenaLen: number;
  packageBase: number;
  packageLen: number;
  /** The code of the first broken guard the audit found; 0 when none. */
  broken: number;
}

/** One 32-bit word of the guest at a device address. */
export type ReadWord = (address: number) => Promise<number>;

/** Read the cell at `cellAddress` (the address of `DKRT_MEM`) word by word, at the offsets of memory.toml. */
export async function readMemoryCell(
  read: ReadWord,
  cellAddress: number,
  layout: MemoryLayout = memoryLayout(),
): Promise<MemoryCell> {
  const at = async (offset: number) => (await read(cellAddress + offset)) >>> 0;
  return {
    arenaBase: await at(layout.cell.arena_base),
    arenaLen: await at(layout.cell.arena_len),
    packageBase: await at(layout.cell.package_base),
    packageLen: await at(layout.cell.package_len),
    broken: await at(layout.cell.broken),
  };
}

/** The cell of a running session: `DKRT_MEM` of the plan, read through the guest's memory. Call it after the boot claim (the cell is zero before). */
export const liveMemory = (session: Session, plan: RuntimePlan): Promise<MemoryCell> =>
  readMemoryCell((address) => word(session, address), planSymbol(plan, 'DKRT_MEM'));

/** The firmware heap allocator's descriptor (finding 162 section 1): word offsets of its base address and its block count; the blocks are 16 bytes each. */
const HEAP_DESC = { base: 4, blocks: 0x14, blockBytes: 16 };

/** The heap's address range [lo, hi), read from the allocator descriptor whose address is the literal at `literalAddress` (the port anchor `cf.mem.site.heap.desc_lit`). */
export async function readHeapRange(read: ReadWord, literalAddress: number): Promise<[number, number]> {
  const desc = (await read(literalAddress)) >>> 0;
  const lo = (await read(desc + HEAP_DESC.base)) >>> 0;
  const blocks = (await read(desc + HEAP_DESC.blocks)) >>> 0;
  return [lo, lo + blocks * HEAP_DESC.blockBytes];
}

/** The firmware heap's range on a running session of `device`: the descriptor comes from the port anchor of its firmware. */
export const liveHeapRange = (session: Session, device: Device, firmware: string): Promise<[number, number]> =>
  readHeapRange((address) => word(session, address), portAnchorAddress(device, firmware, 'cf.mem.site.heap.desc_lit'));

/** The arena's bounds [lo, hi) as the runtime published them in `DKRT_MEM` (the plan must carry that symbol); the `arena` words of `DKRT_STATE` are no longer written. */
export const arenaBounds = async (session: Session, plan: RuntimePlan): Promise<[number, number]> => {
  const cell = await liveMemory(session, plan);
  return [cell.arenaBase, cell.arenaBase + cell.arenaLen];
};

/** The span of the runtime's own code a boot placed in its claimed block: the arena, the package block and the guards between them; empty before the claim. */
export const runtimeCode = (cell: MemoryCell): [number, number][] =>
  cell.arenaBase === 0 ? [] : [[cell.arenaBase, cell.packageBase + cell.packageLen]];
