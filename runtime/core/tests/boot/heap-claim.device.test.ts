import fs from 'node:fs';
import path from 'node:path';
import { openSamples } from '@digi/dk-session/samples';
import { repoRoot } from '@digi/test-support';
import { parse } from 'smol-toml';
import { expect, test } from 'vitest';
import { CARD_SYMBOLS } from '@digi/regression/runtime/card-symbols.ts';
import { cardRig } from '@digi/regression/runtime/card-rig.ts';
import { describeOn } from '@digi/regression/runtime/devices.ts';
import { word } from '@digi/regression/runtime/guest-access.ts';
import { planSymbol } from '@digi/regression/runtime/runtime-plan.ts';
import { RT } from '@digi/regression/runtime/runtime-roots.ts';
import { loadPanelProject, ProjectLog, savePanelProject, type ProtocolRun } from '@digi/regression/runtime/project-kit.ts';

/**
 * The runtime's memory on a device whose file says `[memory] runtime_buffers = "heap"` (the record of this file in project.json lists only that device): the boot claims the
 * arena and the system package block from the firmware's heap, in one block, and a project load that follows still works. What only the firmware shows: the heap is
 * initialised and has a block at the hook (finding 162, section 6), and the sample pool and the project loader allocate from it after the claim. The claim's logic (one request,
 * zeroing, alignment, refusal) is a unit test of `memory/firmware_heap`, the package at the claimed base an assembly test of stage 1.
 *
 * The source is read from `DKRT_MEM`, the cell the claim fills (`[cell]` of runtime/core/memory.toml): the arena and package blocks lie outside the static reserve `DKRT_RESERVE`
 * (still linked in the object, unused on this device), the package follows the arena, and no guard is broken. The project is the stock one, with a sample in the pool: it is saved
 * and loaded through the panel, ending on the project service's events (not a fixed wait; `test/project-user` brings the service onto the card), with no fault.
 */
const cell = (
  parse(fs.readFileSync(path.join(repoRoot(), 'runtime/core/memory.toml'), 'utf8')) as {
    cell: Record<'arena_base' | 'arena_len' | 'package_base' | 'package_len' | 'broken', number>;
  }
).cell;
/** The bytes a claim takes: the arena, the package block and four 16-byte guards: the reserve's length. */
const GUARD = 16;
const SLOT = 0;
/** The fixture that needs the project service (whose events end the save and the load); nothing of it is asserted. */
const USER = 'test/project-user';
const SAMPLE_DIR = 'heap-claim';
const ramp = (n: number) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + 7) & 255);

// the device whose file says `runtime_buffers = "heap"`: the one the record of this file runs on
describeOn('dt2', 'the heap device: runtime memory from the firmware heap', () => {
  const h = cardRig('dt2', 'runtime memory from the firmware heap', {
    dsp: 'zero',
    roots: RT,
    symbols: [...CARD_SYMBOLS, 'DKRT_MEM', 'DKRT_RESERVE'],
    initial: () => ({}),
    project: true,
    uploads: true,
    relaxFs: true,
  });
    test('the boot claims the arena and the package block from the heap, and a project with a sample in the pool loads', async () => {
      const rt = await h.load('heap-claim', { modules: [USER], selection: [h.mod(USER).name] });
      const { session } = rt;
      const usb: ProtocolRun = (f) => h.usb(rt, f);

      const mem = planSymbol(h.plan, 'DKRT_MEM');
      const reserve = planSymbol(h.plan, 'DKRT_RESERVE');
      const read = async (offset: number) => word(session, mem + offset);
      const arena = await read(cell.arena_base);
      const arenaLen = await read(cell.arena_len);
      const pkg = await read(cell.package_base);
      const pkgLen = await read(cell.package_len);
      const reserveEnd = reserve + arenaLen + pkgLen + 4 * GUARD;
      const inReserve = (a: number) => a >= reserve && a < reserveEnd;
      expect(arena, 'the arena is claimed').not.toBe(0);
      expect(inReserve(arena) || inReserve(pkg), `the blocks (arena ${arena.toString(16)}, package ${pkg.toString(16)}) are not in the static reserve ${reserve.toString(16)}`).toBe(false);
      expect(pkg, 'the package block follows the arena in the one claimed block').toBe(arena + arenaLen + 3 * GUARD);
      expect(await read(cell.broken), 'no guard is broken after the boot').toBe(0);

      // a sample in the pool, then the project's save and load; the load allocates from the same heap
      await usb(async (dk) => {
        const samples = openSamples('stock-rpc', { session: dk, hashOf: () => 0 });
        await samples.mkdir(SAMPLE_DIR);
        const bytes = ramp(48_000);
        await samples.put(SAMPLE_DIR, { name: 'tone.wav', bytes, stored: bytes, kind: 'unchanged' });
      });
      const log = await ProjectLog.openBoot(usb, rt.clock);
      const saved = await savePanelProject(rt, { events: log, from: SLOT });
      expect(saved!.args[3], 'the save is ok').toBe(0);
      const loaded = await loadPanelProject(rt, { events: log });
      expect(loaded!.args[3], 'the load is ok').toBe(0);

      expect(await read(cell.broken), 'no guard is broken after the load').toBe(0);
      expect(await read(cell.arena_base), 'the claim did not move').toBe(arena);
      await session.expectNoFault('project with a sample loaded on the heap device');
    }, 900_000);
});
