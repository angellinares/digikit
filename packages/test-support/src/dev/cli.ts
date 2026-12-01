import path from 'node:path';
import { registry } from '@digi/devices/node';
import { moduleManifests, type ModuleManifest } from '../emulator/module-manifests.ts';
import { FIRMWARE } from '../emulator/devices.ts';
import type { Device } from '../index.ts';
import { parseDevArgs, USAGE, type DevArgs } from './args.ts';
import { realIo } from './io.ts';
import { stopKept } from './kept.ts';
import { MENU_PRESET, UI_DEMO_PRESET, modulePreset, resolveModuleId, type Preset } from './presets.ts';
import { describe, type DeviceReport } from './report.ts';
import { defaultShotRoot, type DevRequest } from './request.ts';
import { runDevice, type DevIo } from './run.ts';
import { loadKeys } from './steps.ts';
import { watchDirs, watchLoop } from './watch.ts';

/** What the command line does to the world; the tests give fakes. */
export interface CliDeps {
  io: DevIo;
  manifests(): ReadonlyMap<string, ModuleManifest>;
  out(line: string): void;
  err(line: string): void;
  /** Serve the live browser faceplate of the daemon in RUNDIR until interrupted. */
  faceplate(runDir: string): Promise<void>;
  /** Watch DIRS for edits. */
  watch(dirs: string[], onChange: () => void): () => void;
  /** Ends `--watch` (Ctrl-C). */
  signal: AbortSignal;
}

function requestsOf(args: DevArgs, deps: CliDeps): { requests: DevRequest[]; keys: string | undefined } {
  const known = new Set<string>(Object.keys(FIRMWARE).filter((d) => registry().ids.includes(d)));
  for (const d of args.devices)
    if (!known.has(d)) throw new Error(`unknown device ${JSON.stringify(d)} (one of ${[...known].join(', ')})`);
  let preset: Preset | undefined;
  if (args.preset === 'menu') preset = MENU_PRESET;
  else if (args.preset === 'ui-demo') preset = UI_DEMO_PRESET;
  else if (args.preset?.startsWith('module:')) {
    const name = args.preset.slice('module:'.length);
    if (!name) throw new Error('--module needs a module id or leaf alias');
    const device = args.devices[0] as Device;
    // a stop needs only the id: the manifest may be gone
    if (args.stop)
      preset = {
        request: { target: 'emulator', store: [`${resolveModuleId(name, deps.manifests(), true)}*`], trace: false },
        keys: '',
      };
    else preset = modulePreset(name, device, deps.io.patchSets(device), deps.manifests()).preset;
  }
  if (preset?.only && args.devices.some((d) => d !== preset!.only))
    throw new Error(`this preset is written for ${preset.only}`);
  const base = preset?.request ?? { target: args.target!, store: args.store, trace: args.trace };
  const requests = args.devices.map((device) => ({ ...base, device: device as Device }));
  return { requests, keys: preset ? preset.keys : args.keys };
}

/** The module folders a request watches: everything it loads and everything that module requires. */
function watchedDirs(requests: DevRequest[], deps: CliDeps): string[] {
  const dirs = new Set<string>();
  for (const r of requests) {
    const sets = deps.io.patchSets(r.device);
    const roots = [
      ...(sets[r.target] ?? r.target.split(',')),
      ...r.store.map((s) => s.replace(/\*+$/, '')).filter((s) => !/^(file|synth):/.test(s)),
    ];
    for (const id of deps.io.closure(roots)) dirs.add(deps.io.manifest(id).dir);
  }
  return [...dirs];
}

/** `dk:dev`: build, reload a kept emulator, press the keys, report. Returns the exit code. */
export async function main(argv: string[], deps: CliDeps = realDeps()): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    deps.out(USAGE);
    return 0;
  }
  try {
    const args = parseDevArgs(argv);
    const { requests, keys } = requestsOf(args, deps);
    if (args.stop) {
      for (const request of requests) {
        const stopped = await stopKept(request, deps.io);
        if (stopped.length)
          for (const dir of stopped) deps.out(`${request.device}: daemon stopped (${path.basename(dir)})`);
        else deps.out(`${request.device}: no daemon for ${request.target}`);
      }
      return 0;
    }
    const steps = loadKeys(keys);
    const out = args.out ? path.resolve(args.out) : defaultShotRoot();
    const reports: DeviceReport[] = [];
    const round = async () => {
      reports.length = 0;
      for (const request of requests) {
        const report = await runDevice(
          request,
          { boot: args.boot, requireFresh: args.requireFresh, steps, out },
          deps.io,
        );
        reports.push(report);
        deps.out(args.json ? JSON.stringify(report) : describe(report));
      }
    };
    if (args.watch) {
      deps.err('dk:dev: watching; Ctrl-C ends the loop and the emulator');
      await watchLoop({
        run: round,
        onError: (error) => deps.err(`dk:dev: ${error instanceof Error ? error.message : String(error)}`),
        watch: (onChange) => deps.watch(watchedDirs(requests, deps), onChange),
        signal: deps.signal,
      });
      for (const request of requests) await stopKept(request, deps.io);
      return 0;
    }
    await round();
    if (args.panel) {
      deps.err('Opening the live faceplate; Ctrl-C stops the browser server and keeps the emulator.');
      await deps.faceplate(reports[0]!.runDir);
    }
    return 0;
  } catch (error) {
    deps.err(`dk:dev: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
}

function realDeps(): CliDeps {
  // Ctrl-C ends a watch or the faceplate; during a plain call it keeps its default (the process ends)
  const controller = new AbortController();
  const interruptible = () => void process.once('SIGINT', () => controller.abort());
  return {
    io: realIo(),
    manifests: () => moduleManifests(),
    out: (line) => console.log(line),
    err: (line) => console.error(line),
    faceplate: async (runDir) => {
      interruptible();
      const { serveFaceplate } = await import('./faceplate.ts');
      await serveFaceplate(runDir, controller.signal);
    },
    watch: (dirs, onChange) => {
      interruptible();
      return watchDirs(dirs, onChange);
    },
    signal: controller.signal,
  };
}
