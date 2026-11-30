// Lint check (run by `pnpm lint`): device tests read built artifacts (module packs, sidecars, port files) from dist/ only through the helpers
// of packages/test-support/src/rig/module-artifact.ts and service-files.ts, which call `requireDeclared` (declared-artifacts.ts): the Nx key of a
// narrow device test holds only the artifacts its record declares, and the guard throws on any other. A direct reader would bypass it.
// Scanned: the files of the test dirs and of the helper packages the device tests import (host tests are not device tests and may build a
// fake dist). Outside the helpers: no `dist/modules`, `dist/ports`, `dist/ports-test` and no DIGI_RUNTIME_MODULES. transfer-cli.ts hands the
// whole library directory to `wb transfer` (no single artifact to declare): the one exception.
import { globSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ARTIFACT_READERS = new Set([
  'packages/test-support/src/rig/module-artifact.ts',
  'packages/test-support/src/rig/service-files.ts',
  'packages/test-support/src/rig/declared-artifacts.ts',
  'tests/regression/runtime/transfer-cli.ts',
]);
const DIRS = [
  'tests/**',
  '{modules,runtime,services}/**/tests/**',
  'packages/test-support/src/**',
  'packages/dk-session/src/**',
  'packages/control-client/src/**',
];
const PATTERN = /dist\/(modules|ports-test|ports)\b|DIGI_RUNTIME_MODULES|['"]dist['"]\s*,\s*['"](modules|ports)/;
const isHostTest = (file) =>
  file.includes('/host/') || (file.endsWith('.test.ts') && !file.endsWith('.device.test.ts'));

/** The problems of one file's text: a line outside a comment that names a dist artifact directory. */
export const artifactReaderProblems = (file, text) =>
  text
    .split('\n')
    .flatMap((line, index) =>
      /^\s*(\/\/|\*|\/\*)/.test(line) || !PATTERN.test(line)
        ? []
        : [
            `${file}:${index + 1}: reads a dist artifact directly; use moduleArtifact, cardPortFile, cardPortTestFile or serviceMapPath`,
          ],
    );

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const files = globSync(
    DIRS.flatMap((dir) => [`${dir}/*.ts`, `${dir}/*.mjs`]),
    { cwd: root, exclude: (name) => name === 'node_modules' || name === 'target' },
  ).filter((file) => !file.includes('node_modules') && !ARTIFACT_READERS.has(file) && !isHostTest(file));
  const problems = files.flatMap((file) => artifactReaderProblems(file, readFileSync(join(root, file), 'utf8')));
  if (problems.length) {
    console.error(`check-artifact-readers: ${problems.length} problem(s)\n${problems.map((p) => `  ${p}`).join('\n')}`);
    process.exit(1);
  }
  console.log(`check-artifact-readers: ok (${files.length} files)`);
}
