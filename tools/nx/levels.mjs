// Nx plugin: the test levels as targets. Every project that has test targets gets the no-op parents `test`, `integration` and
// `e2e`; each depends on the project's own targets of that level (the table is tools/nx/test-levels.mjs), so
// `nx run-many -t integration` runs the integration tests of every project, and `nx affected -t test` the affected hermetic ones.
// A level a project has no target of gets no parent. The level `test?` (a Rust crate not marked hermetic) counts as `test`.
//
// A plugin cannot see the targets other plugins infer, so this one reads the explicit targets of each project.json and runs the
// module and Cargo plugins itself over the same files to learn theirs. The parents depend on the per-project parents of the device
// tests (`test-device`, `test-conformance`), not on the full-input twins (`-all`, `-full`) or the per-file halves (`--`).
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createNodesV2 as cargoNodes } from './cargo.mjs';
import { createNodesV2 as moduleNodes } from './modules.mjs';
import { levelNameOf } from './test-levels.mjs';

/** `{ test: [targets], integration: [...], e2e: [...] }` of a project's target names; empty levels are left out. */
export const levelsOf = (project, targets, tags = []) => {
  const levels = {};
  for (const target of targets) {
    const level = levelNameOf(project, target, tags);
    if (level) (levels[level] ??= []).push(target);
  }
  return levels;
};

const noop = (dependsOn) => ({
  executor: 'nx:noop',
  cache: false,
  dependsOn: dependsOn.sort(),
  inputs: [],
  outputs: [],
});

export const createNodesV2 = [
  '{project.json,**/project.json,**/module.toml,Cargo.toml}',
  async (matched, opts, ctx) => {
    // root -> { name, tags, targets: Set }
    const found = new Map();
    const add = (root, { name, tags, targets }) => {
      const known = found.get(root) ?? { name: undefined, tags: new Set(), targets: new Set() };
      known.name ??= name;
      for (const tag of tags ?? []) known.tags.add(tag);
      for (const target of Object.keys(targets ?? {})) known.targets.add(target);
      found.set(root, known);
    };
    for (const file of matched.filter((f) => f.endsWith('project.json'))) {
      const project = JSON.parse(readFileSync(join(ctx.workspaceRoot, file), 'utf8'));
      add(dirname(file), project);
    }
    for (const plugin of [moduleNodes, cargoNodes]) {
      const [pattern, fn] = plugin;
      const mine = matched.filter((f) =>
        pattern === 'Cargo.toml' ? f === 'Cargo.toml' : /(^|\/)(module\.toml|project\.json)$/.test(f),
      );
      for (const [, result] of await fn(mine, opts, ctx))
        for (const [root, project] of Object.entries(result.projects ?? {})) add(root, project);
    }
    return [
      [
        matched[0],
        {
          projects: Object.fromEntries(
            [...found]
              .map(([root, { name, tags, targets }]) => [root, levelsOf(name, targets, [...tags])])
              .filter(([, levels]) => Object.keys(levels).length)
              .map(([root, levels]) => [
                root,
                { targets: Object.fromEntries(Object.entries(levels).map(([level, deps]) => [level, noop(deps)])) },
              ]),
          ),
        },
      ],
    ];
  },
];
