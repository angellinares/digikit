// Prints `<file> <sha256>` for each repository-relative FILE argument (`missing` when absent): the cache-key line of a gate suite for the
// artifacts it runs (dist/coupled-<device>.json holds the sha256 of the built coupled-run binary, dist/bytes/daemon-test-<device>.key the
// daemon part of a device test key). A suite reads these as a `runtime` input instead of `dependentTasksOutputFiles`: the key still follows
// the built bytes (Nx hashes a task only after its `dependsOn` tasks finished, so the files are the fresh build), but `nx affected` no longer
// selects the suite for every input of the build task, only for the sources the suite lists itself.
// Usage: node tools/nx/built-hashes.mjs FILE...
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256FileOrMissing } from './digest.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

for (const file of process.argv.slice(2)) console.log(`${file} ${await sha256FileOrMissing(resolve(root, file))}`);
