/**
 * The undeclared-artifact guard. A device test loads packs, service files and port files from dist/, and its Nx cache key holds only the ones its
 * `runtimeAcceptance` record names (tools/nx/device-test-keys.mjs: `packOutputs`, the port outputs). A test that loads another one would replay a cached
 * result when that file changes. tools/nx/device-tests.mjs puts the declared list in `DIGI_DECLARED_ARTIFACTS` for the task (comma separated):
 *  - `pack:<leaf>`: the pack of a module (`dist/modules/<device>/<leaf>.*`, the leaf is the last part of the module id);
 *  - `port`, `port-test`: the port files of `dist/ports` and `dist/ports-test`;
 *  - `*`: every artifact (a full or merge key holds them all).
 * `DIGI_DECLARED_RECORD` names the project and test files to fix. Without the variable (a hand run, a host test) nothing is checked. The readers of
 * dist/ artifacts (module-artifact.ts, service-files.ts) call `requireDeclared`; tools/nx/check-artifact-readers.mjs checks that nothing else reads them.
 */
export type ArtifactKind = 'pack' | 'port' | 'port-test';

/** The declared tokens of the task, or null when the run is not an Nx task with a declaration. */
function declared(env: NodeJS.ProcessEnv): Set<string> | null {
  const raw = env.DIGI_DECLARED_ARTIFACTS;
  if (raw === undefined) return null;
  return new Set(raw.split(',').filter(Boolean));
}

/** `name` is the leaf of a module id for a pack; it is ignored for a port file. Throws, naming the artifact and the record, when the task did not declare it. */
export function requireDeclared(kind: ArtifactKind, name = '', env: NodeJS.ProcessEnv = process.env): void {
  const list = declared(env);
  if (!list || list.has('*')) return;
  const token = kind === 'pack' ? `pack:${name}` : kind;
  if (list.has(token)) return;
  const where = env.DIGI_DECLARED_RECORD ?? 'the test project';
  const fix =
    kind === 'pack'
      ? `add the module id ending in "${name}" to \`modules\` of the runtimeAcceptance record (or \`aliases\`) in ${where}`
      : `add a service module to \`modules\` of the runtimeAcceptance record in ${where} (a port file is declared with a service)`;
  throw new Error(
    `undeclared artifact ${token}: this device test loads it, but its cache key does not hold it, so a stale result would replay when it changes. Fix: ${fix}.`,
  );
}
