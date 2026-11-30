// Check (the `project-flow-ports` target of the workspace project, which `lint` depends on): in every `[<device>."<version>"]` table of
// packages/workbench-core/src/data/device-facts/project-flow.toml the current slot byte equals the value the port file ports/<device>-<version>.toml declares as
// `cf.project.value.slot_byte`, and the slot table offset equals its `cf.project.value.rec_base`. The Workbench file keeps copies because its host code (the browser
// bundle) reads no port file; the port is the source, so a copy that differs fails. The mmcfs pointer has no port value and stays a Workbench fact. Run by hand: `node tools/nx/project-flow-ports.mjs`.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'smol-toml';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SLOT_BYTE = 'cf.project.value.slot_byte';
const REC_BASE = 'cf.project.value.rec_base';

const flow = parse(readFileSync(join(root, 'packages/workbench-core/src/data/device-facts/project-flow.toml'), 'utf8'));
const failures = [];
for (const [device, byVersion] of Object.entries(flow)) {
  for (const [version, facts] of Object.entries(byVersion)) {
    const file = `ports/${device}-${version}.toml`;
    if (!existsSync(join(root, file))) {
      failures.push(`project-flow.toml [${device}."${version}"]: no ${file}`);
      continue;
    }
    const anchors = parse(readFileSync(join(root, file), 'utf8')).anchor ?? [];
    for (const [name, field, have] of [
      [SLOT_BYTE, 'current_slot_byte', facts.current_slot_byte],
      [REC_BASE, 'slot_table.offset', facts.slot_table.offset],
    ]) {
      const anchor = anchors.find((a) => a.name === name);
      if (!anchor) failures.push(`${file}: no ${name}`);
      else if (anchor.addr !== have)
        failures.push(
          `project-flow.toml [${device}."${version}"] ${field} 0x${have.toString(16)} differs from ${file} ${name} 0x${anchor.addr.toString(16)}`,
        );
    }
  }
}
if (failures.length) {
  console.error(failures.join('\n'));
  process.exit(1);
}
