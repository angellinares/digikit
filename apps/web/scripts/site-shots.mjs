// Captures the device screens used by the site and the README: boots DT2 in the coupled emulator (`dk:dev`) with the shipped
// modules on the card, opens the DIGIKIT menu and the MODULES list, and copies both images into public/images.
// --list prints the module list and does not start the emulator.
import { SITE_DEVICES } from '../src/data/site-devices.mjs';
import { readFileSync, readdirSync, existsSync, mkdirSync, copyFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { parse } from 'smol-toml';
import { isShipped, shippedDevices, SHIPPED_KINDS } from '../src/data/shipped.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

const ids = [];
for (const kind of SHIPPED_KINDS) {
  const base = join(root, 'modules', kind);
  if (!existsSync(base)) continue;
  for (const author of readdirSync(base, { withFileTypes: true }).filter((e) => e.isDirectory())) {
    for (const e of readdirSync(join(base, author.name), { withFileTypes: true })) {
      const dir = `modules/${kind}/${author.name}/${e.name}`;
      const file = join(root, dir, 'module.toml');
      if (!e.isDirectory() || !existsSync(file)) continue;
      const manifest = parse(readFileSync(file, 'utf8'));
      if (!isShipped(manifest, dir) || !shippedDevices(manifest, SITE_DEVICES).includes('dt2')) continue;
      ids.push(manifest.module.id);
    }
  }
}
const leaf = (id) => id.split('/').pop().toLowerCase();
ids.sort((a, b) => (leaf(a) < leaf(b) ? -1 : leaf(a) > leaf(b) ? 1 : 0));
const store = ids.map((id, i) => (i % 3 === 0 ? `${id}*` : id)).join(',');

if (process.argv.includes('--list')) {
  console.log(store);
  process.exit(0);
}

const devDev = join(root, 'tools', 'devtools', 'dk-dev.mjs');
const keys =
  'tap:NO,wait:300,tap:SETTINGS,wait:400,tap:DOWN*8,wait:150,tap:YES,wait:500,shot:digikit,tap:DOWN*3,tap:YES,wait:800,shot:modules';
// dk:dev (TypeScript, tools/devtools/dk-dev.mjs): the kept daemon that the run starts is ended by --stop
const run = (args) =>
  execFileSync('node', [devDev, 'emulator', '--device', 'dt2', '--store', store, ...args], {
    cwd: root,
    stdio: 'inherit',
  });

try {
  run(['--keys', keys]);
} finally {
  run(['--stop']);
}

const shots = join(root, 'out', 'runs', 'devreload', 'dt2');
const images = join(root, 'apps', 'web', 'public', 'images');
mkdirSync(images, { recursive: true });
copyFileSync(join(shots, 'modules.png'), join(images, 'device-modules.png'));
copyFileSync(join(shots, 'digikit.png'), join(images, 'device-digikit.png'));
