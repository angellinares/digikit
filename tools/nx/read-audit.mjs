// Read audit command (docs/TESTING.md "Read audit"): compares the files a device test read with the cache key of its task and lists the reads the
// key does not cover. Not a test and not a gate step: run it on request after a device run recorded the reads.
//   DIGI_READ_AUDIT=<dir> pnpm nx:pilot run <project>:test-device--<file>--<device> --skip-nx-cache   (one run records; the cache would replay)
//   node tools/nx/read-audit.mjs <dir>
// tests/regression/read-audit-setup.ts writes <dir>/<test file>.<device>.json ({ testFile, project, target, reads, modules }); this reads the inputs
// of that task with `nx show target inputs <project>:<target> --json` (its `files` and `depOutputs`) and reports every read or loaded module that is
// no input. A read of a directory (`name/`) is covered when any input lies below it. Exit 1 when something is uncovered.
// `--compact` prints one line per uncovered read (`file: half: read PATH — add to the record's sources/modules`) and one summary line;
// `--warn-only` exits 0 whatever it found (the gate's passive step, tools/nx/gate.mjs: report first, switch to failing with DIGI_GATE_READ_AUDIT=fail).
import { execFile } from 'node:child_process';
import { builtinModules } from 'node:module';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, matchesGlob, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { CELLS, syxPath } from './device-inputs.mjs';
import { DRIVER_ROOTS, DRIVER_SUBJECT_FILES, HARNESS_DIRS } from './device-test-keys.mjs';

// Paths the run itself produces or the toolchain owns: never inputs.
export const IGNORED = ['node_modules/', '.git/', '.nx/', 'out/', 'dist/native-target/', '.pnpm-store/'];

// Does the task's key hold a built file matching `glob`? (`depOutputs` as resolved now, or the declared `dependentTasksOutputFiles` pattern.)
const holds = (inputs, glob) =>
  (inputs.depOutputs ?? []).some((file) => matchesGlob(file, glob)) ||
  (inputs.patterns ?? []).some((pattern) => matchesGlob(pattern, glob));

// Files a key holds through a proxy: a rule applies only when the task's key holds the proxy file.
const PROXIES = [
  {
    category: 'proxy:hashed-files',
    kinds: ['reads'],
    // Untracked files that a target hashes in a `runtime` input, `node tools/nx/firmware-hash.mjs --stock | --cells | PATH` (`--stock`: the images that devices/*.toml
    // names; `--cells`: the image of each acceptance cell and its analysis files under out/): the key holds the sha256 of each file, so a changed byte changes the
    // key. Used by `@digi/web:test-wasm` and `tools:python-tests-integration`.
    match: (path, inputs) =>
      (inputs.runtime ?? []).some(
        (command) =>
          command.includes('firmware-hash.mjs') &&
          ((command.includes('--stock') && /^firmware\/[^/]+\.syx$/.test(path)) ||
            (command.includes('--cells') &&
              /^(firmware\/[^/]+\.syx|out\/(cfdb|firmware|ghidra|sections)\/.*)$/.test(path)) ||
            command.split(/\s+/).includes(path)),
      ),
  },
  {
    category: 'proxy:images',
    kinds: ['reads'],
    // The patched images. `patchkit:device-images` (tools/nx/device-images.mjs) runs `patchkit apply` per image job and writes one line per job with the
    // sha256 of the image, the plan and the address map, to dist/bytes/images.sha256 (all devices) and to dist/bytes/images-<device>.sha256 (the lines of
    // that device, from the same `lines`). dist/bytes/images/<device>/ holds the files those hashes are of (`<id>.syx`, `.plan.json`, `.addrmap.json`,
    // the `.roots.json` the job was given, and the `.info` text of a patch set's plan). The key holds images-<device>.sha256, so a changed image,
    // plan, address map or roots list of the device changes the key.
    match: (path, inputs) =>
      (path === 'dist/bytes/images.sha256' || path.startsWith('dist/bytes/images/')) &&
      holds(inputs, 'dist/bytes/images-*.sha256'),
  },
  {
    category: 'proxy:daemon',
    kinds: ['reads'],
    // dist/daemons.json (`verify_build daemons --env-out`, tools/devtools/verify_build.py) names the stored digi-emud of each device, which the run starts.
    // Its key (dist/bytes/daemon-test-<device>.key, written by the same command from `emud_key.test_key`) hashes the files that daemon was built from and
    // the key of its core library; a device without a DSP follows dist/bytes/daemon-nodsp.sha256, the hash of its binary. The path in daemons.json moves
    // with the build key, which holds more (patchkit sources), so the test key changes whenever the binary a test sees changes.
    match: (path, inputs) =>
      path === 'dist/daemons.json' &&
      (holds(inputs, 'dist/bytes/daemon-test-*.key') || holds(inputs, 'dist/bytes/daemon-nodsp.sha256')),
  },
  {
    category: 'proxy:firmware',
    kinds: ['reads'],
    // The stock images: `node tools/nx/device-inputs.mjs` (a `runtime` input of every device key) hashes `syxPath(cell)` of every acceptance cell with
    // sha256FileOrMissing, and the ready dirs and the sample card of a device; the file read is the same path.
    match: (path, inputs) =>
      (inputs.runtime ?? []).some((command) => command.includes('device-inputs.mjs')) &&
      CELLS.some((cell) => path === relative(root, syxPath(cell))),
  },
  {
    category: 'proxy:pack',
    kinds: ['reads'],
    // A source file of a module whose pack the key holds (`modules/<kind>/<author>/<name>/src/...`): the pack target takes `src/**` as an input
    // (module-build.mjs packTarget), so the bytes of the pack the key holds change with the file.
    match: (path, inputs) => {
      const m = /^modules\/[^/]+\/[^/]+\/([^/]+)\/src\//.exec(path);
      return !!m && (holds(inputs, `dist/modules/*/${m[1]}.dkm`) || holds(inputs, `dist/modules/*/${m[1]}.dks`));
    },
  },
  {
    category: 'proxy:derived',
    kinds: ['reads'],
    // Scratch folders the test itself writes before it reads them back (providers.device.test.ts `scratch()`, service-reload.device.test.ts: a packed variant of
    // a fixture service, a tampered port file). Their bytes come from the packs and port files the key holds, through the code of the test.
    match: (path) => path.startsWith('dist/svc-providers/') || path.startsWith('dist/svc-reload/'),
  },
];

// Reads that no input lists and that are still not gaps. Each rule names the category the report counts and says why. A rule that names a
// proxy is only valid while the proxy key changes when the file does: the evidence is in the comment, check it again when the writer changes.
// `kinds`: which of the record's lists the rule applies to (`reads`, `modules`).
export const EXCLUSIONS = [
  {
    category: 'audit-setup',
    kinds: ['modules'],
    // Vitest loads the audit's own setup file (`setupFiles` of tests/regression/vitest.config.ts) only when DIGI_READ_AUDIT is set.
    match: (path) => path === 'tests/regression/read-audit-setup.ts',
  },
  {
    category: 'audit-setup',
    kinds: ['reads', 'modules'],
    // The Python recorder (tools/devtools/py_read_audit/sitecustomize.py) loads only when DIGI_READ_AUDIT is set and its directory is on PYTHONPATH.
    match: (path) => path.startsWith('tools/devtools/py_read_audit/'),
  },
  {
    category: 'manifest-walk',
    kinds: ['reads'],
    // A directory listing under the module trees (`manifestFiles` of apps/web/tests/support/patchkit-env.ts and the bundle builder walk them to find `module.toml`):
    // what the walk finds is the set of `module.toml` files, and the key holds `{modules,runtime,services}/**/module.toml`; a file of another name changes no result.
    match: (path, inputs) =>
      path.endsWith('/') &&
      /^(modules|runtime|services|tests\/fixtures\/modules)\//.test(path) &&
      (inputs.files ?? []).some((file) => file.endsWith('/module.toml')),
  },
  {
    category: 'dependency-install',
    kinds: ['reads'],
    // The listing of an installed `node_modules` inside a test fixture (tests/fixtures/modules/*/workbench/node_modules/): a walk passes through it; no file of it is read.
    match: (path) => path.endsWith('/') && path.includes('/node_modules/'),
  },
  {
    category: 'node-builtin',
    kinds: ['modules'],
    // Vitest reports a Node builtin imported by a test as a module path relative to the test root (`tests/regression/zlib`, `.../timers/promises`):
    // it is not a file of the repository.
    match: (path) => {
      const name = path.startsWith('tests/regression/') ? path.slice('tests/regression/'.length) : null;
      return name !== null && builtinModules.includes(name);
    },
  },
  {
    category: 'driver',
    kinds: ['reads', 'modules'],
    // The code a test drives the device with (DRIVER_ROOTS): its own host tests cover it, so a merge or narrow key leaves it out on purpose
    // (device-test-keys.mjs `withoutDriver`; full keys keep it). DRIVER_SUBJECT_FILES and HARNESS_DIRS are not driver code: they stay in the key.
    match: (path) =>
      DRIVER_ROOTS.some((root) => path.startsWith(root)) &&
      !DRIVER_SUBJECT_FILES.includes(path) &&
      !HARNESS_DIRS.some((dir) => path.startsWith(dir)),
  },
  {
    category: 'run-produced',
    kinds: ['reads'],
    // The boot caches the run claims and fills (docs/TESTING.md "Nx cache": "Not in the key on purpose: dist/session-cache"). The run dirs are named by the
    // daemon build key; the cards under dist/session-cache/cards are named by the hash of their inputs (spec, .dkm, .syx, plusdrive, system package,
    // devices/*.toml; card-cache.ts), which are in the key.
    match: (path) => path.startsWith('dist/session-cache/'),
  },
  ...PROXIES,
];

/** The category of an excluded path, or null. */
export const excludedBy = (path, kind, inputs = {}) =>
  EXCLUSIONS.find((rule) => rule.kinds.includes(kind) && rule.match(path, inputs))?.category ?? null;

/**
 * The reads and modules of one audit record that no input covers, split into `reads` and `modules` (gaps) and `excluded`
 * (`{ category: { reads: n, modules: n } }`, distinct paths). `inputs` is `{ files, depOutputs }`.
 */
export function uncovered(audit, inputs, ignored = IGNORED) {
  const known = new Set([...(inputs.files ?? []), ...(inputs.depOutputs ?? [])]);
  const list = [...known];
  const covered = (path) =>
    ignored.some((prefix) => path.startsWith(prefix)) ||
    known.has(path) ||
    // a built file the lane has not built is no entry of `depOutputs`: the target's own input pattern covers it
    (inputs.patterns ?? []).some((pattern) => matchesGlob(path, pattern)) ||
    (path.endsWith('/') && list.some((input) => input.startsWith(path)));
  const excluded = {};
  const miss = (paths, kind) =>
    [...new Set(paths ?? [])]
      .filter((path) => {
        if (covered(path)) return false;
        const category = excludedBy(path, kind, inputs);
        if (!category) return true;
        excluded[category] ??= { reads: 0, modules: 0 };
        excluded[category][kind]++;
        return false;
      })
      .sort();
  return { reads: miss(audit.reads, 'reads'), modules: miss(audit.modules, 'modules'), excluded };
}

/** The audit records of a directory (the *.json files). */
export const auditRecords = (dir) =>
  readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => ({ name, ...JSON.parse(readFileSync(join(dir, name), 'utf8')) }));

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const run = promisify(execFile);
const nx = async (...args) => {
  const { stdout } = await run('node', ['tools/nx/nx.mjs', ...args, '--json'], { cwd: root, maxBuffer: 1 << 28 });
  return JSON.parse(stdout.slice(stdout.indexOf('{')));
};
const projects = new Map();
/** The inputs of a task: `files` and `depOutputs` as `nx show target inputs` resolves them now, and `patterns`, the `dependentTasksOutputFiles` globs the target declares. */
const taskInputs = async (project, target) => {
  const inputs = await nx('show', 'target', 'inputs', `${project}:${target}`);
  if (!projects.has(project)) projects.set(project, nx('show', 'project', project));
  const declared = (await projects.get(project)).targets[target]?.inputs ?? [];
  return { ...inputs, patterns: declared.map((input) => input?.dependentTasksOutputFiles).filter(Boolean) };
};

/**
 * The compact report of the records of a directory: one line per uncovered read or module, `file: half: read PATH — add to the record's sources/modules`
 * (a module: `module PATH`), then a summary line. `inputsOf(project, target)` gives `{ files, depOutputs }`. Records without an Nx task are counted, not listed.
 */
export function compactReport(records, inputsOf) {
  const cache = new Map();
  const lines = [];
  let count = 0;
  let noTask = 0;
  for (const audit of records) {
    if (!audit.project || !audit.target) {
      noTask++;
      continue;
    }
    const key = `${audit.project}:${audit.target}`;
    if (!cache.has(key)) cache.set(key, inputsOf(audit.project, audit.target));
    const miss = uncovered(audit, cache.get(key));
    const half = audit.device ?? 'x';
    for (const path of miss.reads)
      lines.push(`${audit.testFile}: ${half}: read ${path} — add to the record's sources/modules`);
    for (const path of miss.modules)
      lines.push(`${audit.testFile}: ${half}: module ${path} — add to the record's sources/modules`);
    count += miss.reads.length + miss.modules.length;
  }
  lines.push(
    `read audit: ${records.length} records, ${count} uncovered reads${noTask ? `, ${noTask} without an Nx task` : ''}`,
  );
  return { lines, count };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const flags = process.argv.slice(3);
  const dir = process.argv[2];
  if (!dir || dir.startsWith('--')) {
    console.error('usage: node tools/nx/read-audit.mjs <audit dir> [--compact] [--warn-only]');
    process.exit(2);
  }
  const warnOnly = flags.includes('--warn-only');
  const compact = flags.includes('--compact');
  const all = auditRecords(dir);
  const records = all.filter((audit) => {
    if (audit.project && audit.target) return true;
    if (compact) return false;
    console.log(`${audit.testFile}: no Nx task recorded (run it as an Nx target); skipped`);
    return false;
  });
  // the inputs of each task, four `nx show` at a time; DIGI_READ_AUDIT_INPUTS=<file> keeps them between runs (a run after a key change must not use it)
  const saved = process.env.DIGI_READ_AUDIT_INPUTS;
  const inputs = new Map(saved && existsSync(saved) ? Object.entries(JSON.parse(readFileSync(saved, 'utf8'))) : []);
  const tasks = [...new Set(records.map((audit) => `${audit.project}:${audit.target}`))].filter(
    (key) => !inputs.has(key),
  );
  let next = 0;
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      while (next < tasks.length) {
        const key = tasks[next++];
        const at = key.indexOf(':');
        inputs.set(key, await taskInputs(key.slice(0, at), key.slice(at + 1)));
      }
    }),
  );
  if (saved) writeFileSync(saved, JSON.stringify(Object.fromEntries(inputs)));
  if (compact) {
    const { lines, count } = compactReport(all, (project, target) => inputs.get(`${project}:${target}`));
    for (const line of lines) console.log(line);
    process.exit(count && !warnOnly ? 1 : 0);
  }
  let bad = 0;
  const excluded = {};
  for (const audit of records) {
    const key = `${audit.project}:${audit.target}`;
    const miss = uncovered(audit, inputs.get(key));
    for (const [category, counts] of Object.entries(miss.excluded)) {
      excluded[category] ??= { reads: 0, modules: 0 };
      excluded[category].reads += counts.reads;
      excluded[category].modules += counts.modules;
    }
    const count = miss.reads.length + miss.modules.length;
    if (!count) continue;
    bad += count;
    console.log(`${key} (${audit.testFile}): ${count} not covered by the key`);
    for (const path of miss.reads) console.log(`  read    ${path}`);
    for (const path of miss.modules) console.log(`  module  ${path}`);
  }
  console.log(`${records.length} records, ${inputs.size} tasks`);
  for (const [category, { reads, modules }] of Object.entries(excluded).sort())
    console.log(`  excluded ${category}: ${reads} reads, ${modules} modules (paths summed over records)`);
  console.log(`  gaps: ${bad}`);
  process.exit(bad && !warnOnly ? 1 : 0);
}
