// The Memory panel's backend in the preview (replaces ../src/memory-backend.ts): CAPACITY and MODULES of a fake device, for explicit layout fixtures. The state is in the address: `card=<device id>` (the device: its limits, its page rows and whether its runtime memory is the firmware heap come from its device file, `devices/*.toml`; default the first runtime device), `mem=pluck|full|empty|dsp` (what is loaded), `health=bad|damaged` (the health flags of the newest HEALTH entry):
//   pluck  Pluck and Remote control, and one module that is not in the library (the default)
//   full   a machine pair, an effect, a tool and the unknown module
//   empty  nothing loaded
//   dsp    Pluck, Wavetable and FM 4-op: the DSP memory is nearly full
//   split  as pluck, with the free CPU memory split in blocks (largest block 90 KiB)
//   over   as dsp, with the DSP memory used above its limit
// The fake answers as the runtime does: a HEAP row only on a device whose runtime memory is the firmware heap.
// The figures go through the app's own `buildBars`, so the picture is what a device with these modules shows.
import { stockFirmware } from '@digi/devices';
import type { Caps } from '@digi/workbench-core/modules/fit.ts';
import { isDeviceId, registry, runtimeDeviceIds } from '@digi/workbench-core/data/device-profiles.ts';
import { HEALTH_FLAG } from '@digi/dk-session/gen_host_dir';
import { buildBars, memoryWarning, type KnownModule } from '../src/memory-core';
import { heapCapacity } from './heap-capacity';
import { PAUSED } from '../src/desktop-env';

export { PAUSED };
import { readMemory as readTargetMemory, type MemoryReading } from '../src/memory-backend';

const query = new URLSearchParams(location.search);
const asked = query.get('card') ?? '';
const device = registry.get(isDeviceId(asked) && runtimeDeviceIds.includes(asked) ? asked : runtimeDeviceIds[0]!);
const mem = query.get('mem');
const HEALTH_FLAGS: Record<string, number> = { bad: HEALTH_FLAG.HEAP_BAD, damaged: HEALTH_FLAG.MEMORY_DAMAGED };

const LOADED: Record<string, string[]> = {
  pluck: ['pluck', 'remote', 'someone/mystery'],
  full: ['sine', 'pluck', 'chorus', 'remote', 'someone/mystery'],
  empty: [],
  dsp: ['pluck', 'wavetable', 'fm4'],
  split: ['pluck', 'remote', 'someone/mystery'],
  over: ['pluck', 'wavetable', 'fm4'],
};
const KiB = 1024;

const machine = (name: string, label: string, size: number, dsp: number): KnownModule => ({
  name,
  label,
  group: 'Machines',
  needs: {
    file_size: size * KiB,
    ARENA: 4096,
    ARENA_XFER: 2048,
    DSP_AREA: dsp * KiB,
    DSP_ALIGN: 8,
    MACHINE_ROWS: 1,
    VOICE_ROWS: 1,
    PARAM_ROWS: 4,
  },
});
const known: KnownModule[] = [
  machine('sine', 'Sine', 18, 200),
  machine('pluck', 'Pluck', 42, 259),
  machine('wavetable', 'Wavetable Voyager with a rather long display name', 60, 420),
  machine('fm4', 'FM 4-op', 61, 600),
  { name: 'chorus', label: 'Chorus', group: 'Effects', needs: { ARENA: 4096 } },
  { name: 'remote', label: 'Remote control', group: 'Tools', needs: { ARENA: 4096 } },
];

export async function readMemory(...args: Parameters<typeof readTargetMemory>): Promise<MemoryReading> {
  if (!mem) return readTargetMemory(...args);
  const names = LOADED[mem] ?? [];
  const used = { ARENA: 0, DSP_AREA: 0, MACHINE_ROWS: 0, PARAM_ROWS: 0, PAGE_ROWS: 0 };
  for (const n of names) {
    const m = known.find((module) => module.name === n);
    // a module that is not in the library takes arena, DSP memory and rows of its own (the panel shows them as "other")
    const needs = m?.needs ?? { ARENA: 12 * KiB, DSP_AREA: 40 * KiB, MACHINE_ROWS: 1, PARAM_ROWS: 2 };
    used.ARENA += needs.ARENA ?? 0;
    used.DSP_AREA += needs.DSP_AREA ?? 0;
    used.MACHINE_ROWS += needs.MACHINE_ROWS ?? 0;
    used.PARAM_ROWS += needs.PARAM_ROWS ?? 0;
  }
  if (names.length) used.ARENA += 6 * KiB; // the runtime's own blocks
  const c = (limit: number, u: number) => ({ limit, used: u, largest: limit - u });
  const limit = (key: string) => device.limits[key] ?? 0;
  const caps: Caps = {
    MODULES: c(limit('modules'), names.length),
    ARENA: c(limit('arena_bytes'), used.ARENA),
    DSP_AREA: c(device.dspAreaBytes ?? 0, used.DSP_AREA),
    MACHINE_ROWS: c(limit('machine_rows'), used.MACHINE_ROWS),
    PARAM_ROWS: c(limit('param_rows'), used.PARAM_ROWS),
    PAGE_ROWS: c(limit('page_rows'), 0),
  };
  Object.assign(caps, heapCapacity(device.id, 3 * 1024 * KiB + used.ARENA));
  if (mem === 'split') caps.ARENA.largest = 90 * KiB;
  if (mem === 'over') caps.DSP_AREA.used += 80 * KiB;
  await new Promise((r) => setTimeout(r, 120));
  return {
    port: `${device.id}-${stockFirmware(device)?.version ?? ''}`,
    bars: buildBars(caps, names, known),
    loaded: names.length,
    warning: memoryWarning(HEALTH_FLAGS[query.get('health') ?? ''] ?? null),
  };
}
