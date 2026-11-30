// Check (the `project-flow-ports` target of the workspace project, which `lint` depends on): the current slot byte of every
// `[<device>."<version>"]` table of packages/workbench-core/src/data/device-facts/project-flow.toml equals the value the port file
// ports/<device>-<version>.toml declares as `cf.project.value.slot_byte`. The Workbench file keeps a copy because its host code reads no port file;
// the port is the source, so a copy that differs fails. Run by hand: `node tools/nx/project-flow-ports.mjs`.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'smol-toml';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const FIELD = 'cf.project.value.slot_byte';

const flow = parse(readFileSync(join(root, 'packages/workbench-core/src/data/device-facts/project-flow.toml'), 'utf8'));
const failures = [];
for (const [device, byVersion] of Object.entries(flow)) {
  for (const [version, facts] of Object.entries(byVersion)) {
    const file = `ports/${device}-${version}.toml`;
    if (!existsSync(join(root, file))) {
      failures.push(`project-flow.toml [${device}."${version}"]: no ${file}`);
      continue;
    }
    const anchor = (parse(readFileSync(join(root, file), 'utf8')).anchor ?? []).find((a) => a.name === FIELD);
    if (!anchor) failures.push(`${file}: no ${FIELD}`);
    else if (anchor.addr !== facts.current_slot_byte)
      failures.push(
        `project-flow.toml [${device}."${version}"] current_slot_byte 0x${facts.current_slot_byte.toString(16)} differs from ${file} ${FIELD} 0x${anchor.addr.toString(16)}`,
      );
  }
}
if (failures.length) {
  console.error(failures.join('\n'));
  process.exit(1);
}
