// core/sample-pool: the firmware-free logic of the DT2 backing (slot choice, PCM planes, free space).
//
// The header runtime/platform/sample-pool/src/cf/pool_core.h takes plain data, so a host C compiler runs it. The firmware calls and the
// stock reset are tested in the emulator, not here.
import { buildCHarness } from '@digi/test-support/c-harness';
import { expect, test } from 'vitest';

const POOL = 'runtime/platform/sample-pool';

test('pool core logic', () => {
  const run = buildCHarness({
    sources: [`${POOL}/tests/pool-core-host.c`],
    includes: [`${POOL}/src`, 'runtime/core/include'],
    std: null,
    warnings: ['-Wall', '-Werror'],
  }).run();
  const out: Record<string, string[]> = {};
  for (const line of run.lines) {
    const [key = '', ...rest] = line.split(/\s+/);
    out[key] = rest;
  }
  const nw = (phys: number) => 0x10000000 + ((phys - 0x80000000) >> 2);
  const hex = (n: number) => n.toString(16);
  const base = 0x8422b9c8;
  // the DSP's normal-word alias of a DDR byte; none outside the alias or off a word boundary
  expect(out.nw32).toEqual([hex(nw(base)), '0', '0']);
  // mono: PCM at block + 64, both planes the same
  expect(out.mono).toEqual(['0', hex(nw(base + 0x10000 + 64)), hex(nw(base + 0x10000 + 64)), '1000', '48000', '1']);
  // stereo: left at block + 32, right at block + A/2 + 32
  expect(out.stereo).toEqual(['0', hex(nw(base + 0x10000 + 32)), hex(nw(base + 0x10000 + 4096 + 32)), '1000', '48000', '2']);
  expect(out.notrailer).toEqual(['0', '1000']);
  expect(out.bad).toEqual(['-5', '-5', '-5', '-5', '-5', '-5']);
  // slots from 0x3ff down; busy and stock-used slots are skipped; none left gives 0
  expect(out.pick0).toEqual(['3ff']);
  expect(out.pick1).toEqual(['3fd']);
  expect(out.pick2).toEqual(['0']);
  expect(out.pick3).toEqual(['0']);
  expect(out.pick4).toEqual(['0']);
  expect(out.lost).toEqual(['0', '1']);
  // free space: below the loader limit, after the highest record end (0x20000 + 0x4000), minus 8 KiB headroom, in 2-byte frames
  expect(out.free).toEqual([String(Math.floor((0x19000400 - 0x24000 - 8192) / 2)), String(Math.floor((0x19000400 - 8192) / 2))]);
  // a finished load job: as it is; cancelled but loaded = lost and release; cancelled before it started = lost; cancelled and failed = the error
  expect(out.finish).toEqual(['0', '0', '-16', '0', '-15', '1', '-15', '0', '-3', '0']);
}, 60_000);
