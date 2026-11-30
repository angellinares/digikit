// Object-gated selection (docs/TESTING.md "Object-gated selection"): a changed source file that feeds ONLY committed objects selects its
// area or owner only when one of those objects differs from the base beyond provenance.
//
// "Feeds" comes from the Nx graph, not from a list: the file is an input (own files, `inspectTaskInputs` of Nx's hash plan) of the
// `build-objects` target that writes the object (its declared `outputs`), and of no other target that declares outputs (a module pack, a daemon,
// a CLI, an export or a bundle: the uncommitted artifacts). A file that feeds an artifact keeps the ordinary rule.
//
// SOUNDNESS: this rests on `objects-check` (packages/patchkit/project.json), which runs in the gate's first command, before the selection
// of the device tests: it fails when a committed object is older than its sources. With a current object, "the object did not change"
// means "the source did not change what the object contains", so no device test can see the edit through that object. The gate also fails
// when a tracked object changes during the run (tools/nx/object-state.mjs), so a stale object cannot be rebuilt silently under the check.
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Splits the changed files by the object-gated rule. Pure.
 * `feeds(file)`: `{ objects: string[], artifact: boolean }` or undefined (the graph does not know the file).
 * `differs`: the committed objects that differ from the base beyond provenance (a new or removed object counts).
 * Returns `{ unchanged: [{ file, objects }], kept }`: `unchanged` are files whose objects all stayed the same (they select nothing).
 */
export const objectGated = (files, feeds, differs) => {
  const unchanged = [];
  const kept = [];
  for (const file of files) {
    const f = feeds(file);
    if (f && f.objects.length && !f.artifact && !f.objects.some((o) => differs.has(o)))
      unchanged.push({ file, objects: f.objects });
    else kept.push(file);
  }
  return { unchanged, kept };
};

/** Runs the graph inspection in a child process (a graph build takes seconds): a `feeds` function over `files`. */
export const feedsOf = (root, files) => {
  if (!files.length) return () => undefined;
  const done = spawnSync('node', [fileURLToPath(import.meta.url), '--inspect'], {
    cwd: root,
    input: JSON.stringify(files),
    encoding: 'utf8',
    maxBuffer: 1 << 28,
  });
  if (done.status !== 0) throw new Error(`object-feeds: graph inspection failed:\n${done.stderr}`);
  const table = JSON.parse(done.stdout);
  return (file) => table[file];
};

const inspect = async (root, files) => {
  const require = createRequire(resolve(root, 'package.json'));
  const { createProjectGraphAsync } = require('nx/src/project-graph/project-graph');
  const { HashPlanInspector } = require('nx/src/hasher/hash-plan-inspector');
  const graph = await createProjectGraphAsync();
  const inspector = new HashPlanInspector(graph, root);
  await inspector.init();
  const wanted = new Set(files);
  const table = Object.fromEntries(files.map((f) => [f, { objects: [], artifact: false }]));
  for (const node of Object.values(graph.nodes)) {
    for (const [target, config] of Object.entries(node.data.targets ?? {})) {
      const outputs = config.outputs ?? [];
      if (!outputs.length || target.startsWith('test-') || target === 'stock') continue;
      let plan;
      try {
        plan = inspector.inspectTaskInputs({ project: node.name, target }, {}, undefined, true);
      } catch {
        continue;
      }
      const inputs = new Set(Object.values(plan).flatMap((x) => x.files));
      for (const file of wanted) {
        if (!inputs.has(file)) continue;
        if (target === 'build-objects')
          for (const o of outputs) {
            const path = o.replace('{workspaceRoot}/', '').replace('{projectRoot}/', `${node.data.root}/`);
            if (!table[file].objects.includes(path)) table[file].objects.push(path);
          }
        else table[file].artifact = true;
      }
    }
  }
  return table;
};

if (process.argv[1] && process.argv[2] === '--inspect' && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  const table = await inspect(root, JSON.parse(Buffer.concat(chunks).toString('utf8')));
  // Exit after the pipe drained: a pipe takes 64 KiB at a time.
  process.stdout.write(JSON.stringify(table), () => process.exit(0));
}
