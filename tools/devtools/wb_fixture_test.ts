import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import type { WorkbenchRegistry as Registry } from '../../packages/workbench-core/src/data/workbench-devices.ts';
import type { FixturePanelSource } from '../../packages/workbench-core/src/audition/fixture-panel.ts';
import { runHostFixture } from '../../packages/workbench-core/src/audition/host-fixture.ts';
import type { Host } from '../../packages/workbench-core/src/host/host.ts';

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

interface Command {
  host: Host & { close(): void | Promise<void> };
  root: string;
  devices: Registry;
  module: string;
  device: string;
  out: string;
  format?: string;
  progress?: boolean;
  /** Rehearse the project flow; `testSlot` (0-based) fixes the test project's slot, else the highest empty one. */
  projectFlow?: boolean;
  testSlot?: number;
}

function panelSource(root: string, devices: Registry, deviceId: string): FixturePanelSource | undefined {
  const device = devices.devices.find(({ id }) => id === deviceId);
  if (!device) return;
  const file = path.join(root, 'packages/workbench-core/src/data/faceplates', device.stem + '.toml');
  if (!existsSync(file)) return;
  return parseToml(readFileSync(file, 'utf8')).controls as unknown as FixturePanelSource;
}

/** The native core reserves its own folder under out/runs; `--out` receives a copy of what it published. */
function copyInto(from: string, out: string) {
  mkdirSync(out, { recursive: true });
  for (const name of readdirSync(from)) cpSync(path.join(from, name), path.join(out, name), { recursive: true });
}

export async function fixtureTestCommand(options: Command) {
  const { host, root, devices, module, device, format, progress } = options;
  const out = path.resolve(options.out);
  const abort = new AbortController();
  const interrupt = () => abort.abort(new Error('Target fixture interrupted.'));
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  try {
    if (existsSync(out) && readdirSync(out).length) throw new Error(`${out} is not empty.`);
    const port = host.dspQuality?.targetFixture;
    if (!port) throw new Error('This host has no target fixture.');
    const result = await runHostFixture({
      port,
      devices,
      panel: (id) => panelSource(root, devices, id),
      module,
      device,
      project: options.projectFlow ? { testSlot: options.testSlot } : undefined,
      signal: abort.signal,
      onProgress: progress ? (line) => console.error(line) : undefined,
      sampleWasm: async () => {
        const bytes = readFileSync(path.join(root, 'apps/web/public/dksample.wasm'));
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
      },
    });
    copyInto(result.folder, out);
    const reportFile = path.join(out, 'target-test.json');
    const json = existsSync(reportFile) ? readFileSync(reportFile, 'utf8') : '';
    if (format === 'json' && json) console.log(json);
    else console.log(`${module}: ${result.outcome}\n${reportFile}${result.detail ? '\n' + result.detail : ''}`);
    return result.outcome === 'pass' ? 0 : 1;
  } catch (error) {
    console.error('wb: ' + message(error));
    return 1;
  } finally {
    await host.close();
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
  }
}
