// `wb heavy-load`: an automated load test on a physical device over USB (docs/HEAVY-LOAD.md). The scenario, its steps and the report are workbench-core's
// (packages/workbench-core/src/audition/heavy-*.ts); this file connects them to a session: the modules are checked, the heap monitor is switched on
// (transient: it is put back), the sample set is uploaded, the stock project menus are driven and the JSON report is written.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { RuntimeEvents, withHeapMonitor } from '../../packages/dk-session/src/index.ts';
import { HEAVY_DEFAULT, planBytes, heavyPlan } from '../../packages/workbench-core/src/audition/heavy-samples.ts';
import { drainHeap, HeapWatch } from '../../packages/workbench-core/src/audition/heavy-heap.ts';
import { HeavyLoad } from '../../packages/workbench-core/src/audition/heavy-load.ts';
import { heavySteps, missingModules, projectServiceProblem } from '../../packages/workbench-core/src/audition/heavy-scenario.ts';
import { uploadHeavySet } from '../../packages/workbench-core/src/audition/heavy-upload.ts';
import { libraryModule } from '../../packages/workbench-core/src/modules/dktransfer.ts';
import { PROJECT_SERVICE } from '../../packages/workbench-core/src/audition/provision.ts';
import { nameHash, readNeeds } from '../../packages/workbench-core/src/modules/services.ts';
import { projectPanelFor } from '../../packages/workbench-core/src/audition/project-panel.ts';

/** The scratch project's record, kept between runs (not in the run's own folder). */
const SCRATCH_FILE = path.resolve('out/runs/heavy-load/scratch.json');

const scratchStore = {
  read() {
    try {
      return JSON.parse(readFileSync(SCRATCH_FILE, 'utf8'));
    } catch {
      return undefined;
    }
  },
  write(record) {
    mkdirSync(path.dirname(SCRATCH_FILE), { recursive: true });
    writeFileSync(SCRATCH_FILE, JSON.stringify(record) + '\n');
  },
};

/** The folder of the sample store that the set goes into. */
const FOLDER = 'heavy';

/** The run's options from the command line: --mib N (default 64), --seed N (default 1), --out DIR, --slot N (the scratch slot, 1-based); `force` (--force-upload) sends every file, not only the missing or different ones. */
export function heavyOptions(opts, fail) {
  const mib = opts.mib === undefined ? HEAVY_DEFAULT.totalBytes / (1 << 20) : Number(opts.mib);
  if (!Number.isFinite(mib) || mib <= 0 || mib > 512) fail('--mib is a number above 0 and up to 512');
  const seed = opts.seed === undefined ? HEAVY_DEFAULT.seed : Number(opts.seed);
  if (!Number.isInteger(seed) || seed < 0) fail('--seed is a non-negative integer');
  const slotOverride = opts.slot === undefined ? undefined : Number(opts.slot) - 1;
  if (slotOverride !== undefined && !Number.isInteger(slotOverride))
    fail('--slot is a slot number as shown on the device');
  return {
    spec: { ...HEAVY_DEFAULT, totalBytes: Math.round(mib * (1 << 20)), seed },
    force: opts['force-upload'] === true,
    slotOverride,
    discardCurrent: opts['discard-current'] === true,
  };
}

/** The library's modules that hard-need the project service (the carriers), tool modules first, then by id: the order `projectCarrier` uses. */
async function projectCarriers(host, device) {
  const project = nameHash(PROJECT_SERVICE);
  const found = [];
  for (const f of await host.library.scan(device)) {
    if (!f.path.endsWith('.dkm')) continue;
    const bytes = new Uint8Array(await host.library.read(device, f.path));
    const m = await libraryModule(bytes);
    if (m && m.group !== 'Services' && readNeeds(bytes).some((n) => n.hard && n.hash32 === project)) found.push(m);
  }
  return found.sort((a, b) => Number(a.group !== 'Tools') - Number(b.group !== 'Tools') || (a.id < b.id ? -1 : 1));
}

/** The runtime facts INFO gives about memory. The runtime does not report which memory source it took, so that field is null and says why. */
function runtimeFacts(info) {
  return {
    runtime: `${(info.runtime >> 16) & 255}.${(info.runtime >> 8) & 255}.${info.runtime & 255}`,
    fw_id: info.fw_id,
    image_id: info.image_id,
    boot: info.boot ?? null,
    memorySource: null,
    memorySourceNote: 'not readable: INFO and the boot report carry no memory source field in this runtime',
  };
}

/**
 * Runs the scenario on `session` and writes `report.json` to `outDir`. Returns the process status: 0 when every step passed, 1 otherwise.
 * `backend` is the samples backend (bulk or SysEx, already opened by the caller); `device` is the workbench record of the identified device.
 */
export async function heavyLoadCommand({
  session,
  host,
  device,
  backend,
  spec,
  force = false,
  slotOverride,
  discardCurrent = false,
  outDir,
  fail,
  log,
}) {
  const loaded = await session.modules();
  const missing = missingModules(loaded);
  if (missing.length > 0)
    fail(
      `${missing.join(' and ')} must be loaded on the device (wb transfer install ${missing.join(' ')} --restart)`,
      1,
    );
  const info = await session.info();
  const carriers = await projectCarriers(host, info.port);
  const carrierIds = carriers.map((m) => m.id);
  let noService = projectServiceProblem(loaded, carrierIds);
  if (noService) {
    const onCard = new Set((await session.list()).map((c) => c.path));
    const carrier = carriers.find((m) => onCard.has(m.path));
    if (!carrier) fail(noService, 1);
    log(`loading ${carrier.id} (brings in the project service)`);
    const { result } = await session.loadAndWait(carrier.path);
    noService = projectServiceProblem(await session.modules(), carrierIds);
    if (noService) fail(`${noService} (live load of ${carrier.path} gave result ${result})`, 1);
  }
  const clock = session.clock;
  const heapEvents = new RuntimeEvents(session, clock);
  const heap = new HeapWatch(drainHeap(heapEvents));
  const plan = heavyPlan(spec);
  log(`${plan.length} samples, ${(planBytes(plan) / (1 << 20)).toFixed(1)} MiB of audio, seed ${spec.seed}`);
  let report;
  let screen;
  // every popup and dialog text the panel reads: printed now, and put into the step that met it
  const seen = [];
  const panel = await projectPanelFor(session, device, undefined, {
    acceptPopupOk: true,
    onScreen: (kind, text) => {
      const line = `${kind}: ${JSON.stringify(text)}`;
      seen.push(line);
      log(line);
    },
  });
  try {
    report = await withHeapMonitor(session, heapEvents, async (first) => {
      heap.note(first);
      const runner = new HeavyLoad({ clock, heap, onProgress: log, screens: () => seen.splice(0) });
      return runner.run(
        heavySteps({
          panel,
          uploadBytes: planBytes(plan),
          device: device.id,
          slotCount: panel.slotCount,
          slotOverride,
          store: scratchStore,
          discardCurrent,
          log,
          upload: () =>
            uploadHeavySet({
              backend,
              spec,
              folder: FOLDER,
              force,
              onFile: async (index, total) => {
                await heap.collect().catch(() => null);
                if (index % 10 === 0 || index === total) log(`  uploaded ${index} of ${total}`);
              },
            }),
        }),
      );
    });
    // a run that stopped leaves the device as it is (nothing is pressed to clean up): the report says what is on screen
    if (report.outcome !== 'pass') screen = await panel.screen().catch((e) => `(unreadable: ${e.message})`);
  } finally {
    await panel.close().catch(() => undefined);
  }
  const full = {
    device: device.id,
    at: new Date().toISOString(),
    spec,
    samples: plan.length,
    audioBytes: planBytes(plan),
    ...runtimeFacts(info),
    ...report,
    ...(screen === undefined ? {} : { screen }),
  };
  mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, 'report.json');
  writeFileSync(file, JSON.stringify(full, null, 2) + '\n');
  const h = report.heap;
  log(
    `result ${report.outcome}${report.stoppedAt ? ` at "${report.stoppedAt}"` : ''}; heap min free ${h.minFree ?? '?'} B, min largest ${h.minLargest ?? '?'} B, cut ${h.cut}, bad ${h.bad}, lost ${h.lost}`,
  );
  if (screen !== undefined) log(`stopped; the device shows: ${screen}`);
  log(`report ${file}`);
  return report.outcome === 'pass' ? 0 : 1;
}
