// Node loader of the Workbench device facts: the device files of `dir` (default `devices/` of the repository) plus the two fact files.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadDevices } from '@digi/devices/node';
import { withWorkbenchFacts, type WorkbenchRegistry } from '../data/workbench-devices.ts';

const repoDevices = fileURLToPath(new URL('../../../../devices', import.meta.url));
const facts = (name: string) =>
  readFileSync(fileURLToPath(new URL(`../data/device-facts/${name}`, import.meta.url)), 'utf8');

/** The registry of the device files in `dir` with the Workbench-only facts. */
export function loadWorkbenchDevices(dir: string = repoDevices): WorkbenchRegistry {
  const devices: Record<string, string> = {};
  for (const name of readdirSync(dir).filter((n) => n.endsWith('.toml')))
    devices[name] = readFileSync(join(dir, name), 'utf8');
  return withWorkbenchFacts(loadDevices(dir), {
    devices,
    projectFlow: facts('project-flow.toml'),
    stimulus: facts('stimulus.toml'),
  });
}
