import { describe, expect, test } from 'vitest';
import type { Session } from '@digi/test-support';
import { deviceProfile } from '../runtime/device-data.ts';
import { selectDevices } from '../runtime/devices.ts';
import { arenaBounds, liveMemory, memoryLayout, readHeapRange } from '../runtime/memory-cell.ts';
import type { RuntimePlan } from '../runtime/runtime-plan.ts';
import { geometryOf } from '../runtime/synth.ts';

const CELL = 0x4010_0000;
const DL_AREA = 0x4020_0008;

/** A session over a fake guest memory of words, and a plan that carries only the symbols the helpers read. */
function guest(words: Record<number, number>) {
  const client = { memPeek: async (at: number) => words[at] ?? null };
  const plan = {
    symbols: { 'core/runtime@0.1.0:DKRT_MEM': CELL, 'core/dsp-link@0.1.0:_dl_area': DL_AREA },
  } as unknown as RuntimePlan;
  return { session: { client } as unknown as Session, plan };
}

/** The cell the runtime publishes after a claim of `arenaBase` (an arena of `arenaLen` bytes, then a package block of `packageLen`, one guard apart). */
function cellWords(arenaBase: number, arenaLen: number, packageLen: number, broken = 0) {
  const { cell, guard_bytes: guard } = memoryLayout();
  return {
    [CELL + cell.arena_base]: arenaBase,
    [CELL + cell.arena_len]: arenaLen,
    [CELL + cell.package_base]: arenaBase + arenaLen + 2 * guard,
    [CELL + cell.package_len]: packageLen,
    [CELL + cell.broken]: broken,
  };
}

describe('the arena as the test helpers compute it, on a heap device and a static device', () => {
  // the heap device's block is in the firmware heap; the static device's lies in the runtime's own bss: the helpers read the same cell for both
  const placed = { heap: ['in the firmware heap', 0x4500_0010], static: ['in the runtime bss', 0x4040_1230] } as const;
  const rigs = selectDevices().map((device) => {
    const source = deviceProfile(device).memory?.runtime_buffers ?? 'static';
    return { device, source, where: placed[source][0], arenaBase: placed[source][1] };
  });

  test('the registry has a heap device and a static device', () => {
    expect(new Set(rigs.map((r) => r.source))).toEqual(new Set(['heap', 'static']));
  });

  for (const { device, source, where, arenaBase } of rigs) {
    test(`${device} (${source}): the bounds are the cell's arena (${where}) and span the device file's arena bytes`, async () => {
      const lim = deviceProfile(device).limits;
      const { session, plan } = guest(cellWords(arenaBase, lim.arena_bytes!, 327_680));
      const [lo, hi] = await arenaBounds(session, plan);
      expect(lo).toBe(arenaBase);
      expect(hi - lo).toBe(geometryOf(device, plan).arenaFree);
      expect(await liveMemory(session, plan)).toMatchObject({ arenaBase, arenaLen: lim.arena_bytes, broken: 0 });
    });

    test(`${device} (${source}): the geometry's arena figures come from the device file`, () => {
      const lim = deviceProfile(device).limits;
      const g = geometryOf(device, guest({}).plan);
      expect(g.arenaBytes).toBe(lim.arena_bytes);
      expect(g.arenaFree).toBe(lim.arena_bytes! & ~15);
      expect(g.dspBase).toBe(DL_AREA);
    });
  }

  test('an unclaimed cell reads as an empty arena, not a stale link-time range', async () => {
    const { session, plan } = guest(cellWords(0, 0, 0));
    expect(await arenaBounds(session, plan)).toEqual([0, 0]);
  });
});

describe('the heap range of the firmware allocator', () => {
  test('the range is the descriptor base and its block count of 16 bytes', async () => {
    const LITERAL = 0x4011_e972;
    const DESC = 0x402b_45ac;
    const read = async (at: number) =>
      ({ [LITERAL]: DESC, [DESC + 4]: 0x44f3_9c40, [DESC + 0x14]: 0x20_0000 })[at] ??
      Promise.reject(new Error(`unmapped ${at.toString(16)}`));
    expect(await readHeapRange(read, LITERAL)).toEqual([0x44f3_9c40, 0x44f3_9c40 + 0x200_0000]);
  });
});
