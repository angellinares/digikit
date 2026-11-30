// The acceptance cells come from `[acceptance]` of the device files: a device with `firmware` has a cell (and so prebuilt images);
// `ready_dir` is optional and means only "has a snapshot".
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { acceptanceCells, cellShorts, nonCellGlobs } from '../device-files.mjs';

const dir = mkdtempSync(join(tmpdir(), 'cells-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
mkdirSync(join(dir, 'devices'));
const device = (stem, short, extra = '') =>
  writeFileSync(
    join(dir, 'devices', `${stem}.toml`),
    `[device]\nshort = "${short}"\n[[firmware]]\nversion = "1.0"\nfilename = "${short}-old.syx"\n[[firmware]]\nversion = "2.0"\nfilename = "${short}-2.syx"\n${extra}`,
  );
device('a', 'aa', '[acceptance]\nfirmware = "2.0"\nready_dir = "out/r/aa"\nsample_card = true\n');
device('b', 'bb', '[acceptance]\nfirmware = "1.0"\nsample_card = false\n');
device('c', 'cc');

describe('acceptance cells', () => {
  it('takes the firmware file of the acceptance version, the optional ready dir and the sample card', () => {
    expect(acceptanceCells(dir)).toEqual([
      { dev: 'aa', ver: '2.0', syx: 'aa-2.syx', ready: 'out/r/aa', samples: true },
      { dev: 'bb', ver: '1.0', syx: 'bb-old.syx', ready: undefined, samples: false },
    ]);
  });

  it('counts a device without ready_dir as a cell (prebuilt images) and a device without [acceptance] as none', () => {
    expect(cellShorts(dir)).toEqual(['aa', 'bb']);
    expect(nonCellGlobs(dir)).toEqual(['devices/c.toml', 'devices/**/c-*.toml', 'ports/cc-*.toml']);
  });

  it('refuses an acceptance version that has no firmware file', () => {
    device('d', 'dd', '[acceptance]\nfirmware = "9.9"\nsample_card = false\n');
    expect(() => acceptanceCells(dir)).toThrow(/dd: \[acceptance\] firmware 9.9/);
  });
});
