// Read audit command (docs/TESTING.md "Read audit"): compares the files a device test read with the cache key of its task and lists the reads the
// key does not cover. Not a test and not a gate step: run it on request after a device run recorded the reads.
//   DIGI_READ_AUDIT=<dir> pnpm nx:pilot run <project>:test-device--<file>--<device> --skip-nx-cache   (one run records; the cache would replay)
//   node tools/nx/read-audit.mjs <dir>
// tests/regression/read-audit-setup.ts writes <dir>/<test file>.<device>.json ({ testFile, project, target, reads, modules }); this reads the inputs
// of that task with `nx show target inputs <project>:<target> --json` (its `files` and `depOutputs`) and reports every read or loaded module that is
// no input. A read of a directory (`name/`) is covered when any input lies below it. Exit 1 when something is uncovered.
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Paths the run itself produces or the toolchain owns: never inputs.
export const IGNORED = ['node_modules/', '.git/', '.nx/', 'out/', 'dist/native-target/', '.pnpm-store/'];

/** The reads and modules of one audit record that no input covers. `inputs` is `{ files, depOutputs }`. */
export function uncovered(audit, inputs, ignored = IGNORED) {
  const known = new Set([...(inputs.files ?? []), ...(inputs.depOutputs ?? [])]);
  const list = [...known];
  const covered = (path) =>
    ignored.some((prefix) => path.startsWith(prefix)) ||
    known.has(path) ||
    (path.endsWith('/') && list.some((input) => input.startsWith(path)));
  const miss = (paths) => [...new Set(paths ?? [])].filter((path) => !covered(path)).sort();
  return { reads: miss(audit.reads), modules: miss(audit.modules) };
}

/** The audit records of a directory (the *.json files). */
export const auditRecords = (dir) =>
  readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => ({ name, ...JSON.parse(readFileSync(join(dir, name), 'utf8')) }));

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const taskInputs = (project, target) => {
  const out = execFileSync('node', ['tools/nx/nx.mjs', 'show', 'target', 'inputs', `${project}:${target}`, '--json'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 1 << 28,
  });
  return JSON.parse(out.slice(out.indexOf('{')));
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2];
  if (!dir) {
    console.error('usage: node tools/nx/read-audit.mjs <audit dir>');
    process.exit(2);
  }
  const cache = new Map();
  let bad = 0;
  for (const audit of auditRecords(dir)) {
    if (!audit.project || !audit.target) {
      console.log(`${audit.testFile}: no Nx task recorded (run it as an Nx target); skipped`);
      continue;
    }
    const key = `${audit.project}:${audit.target}`;
    if (!cache.has(key)) cache.set(key, taskInputs(audit.project, audit.target));
    const miss = uncovered(audit, cache.get(key));
    const count = miss.reads.length + miss.modules.length;
    if (!count) {
      console.log(`${key} (${audit.testFile}): ok, ${audit.reads.length} reads covered`);
      continue;
    }
    bad += count;
    console.log(`${key} (${audit.testFile}): ${count} not covered by the key`);
    for (const path of miss.reads) console.log(`  read    ${path}`);
    for (const path of miss.modules) console.log(`  module  ${path}`);
  }
  process.exit(bad ? 1 : 0);
}
