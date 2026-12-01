import fs from 'node:fs';
import path from 'node:path';

/** The file a phase record is appended to: `DIGI_PHASE_LOG`, else `phases.jsonl` in the run dir the record names, else `out/regression/phases/<pid>.jsonl` of the workspace. */
export function phaseLogFile(
  record: { session?: unknown },
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): string | undefined {
  if (env.DIGI_PHASE_LOG) return path.resolve(cwd, env.DIGI_PHASE_LOG);
  if (typeof record.session === 'string' && fs.existsSync(record.session)) {
    return path.join(record.session, 'phases.jsonl');
  }
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, 'pnpm-workspace.yaml'))) {
      return path.join(dir, 'out', 'regression', 'phases', `${process.pid}.jsonl`);
    }
    if (path.dirname(dir) === dir) return undefined;
  }
}

/** One whole line per record in one append, so concurrent writers do not tear each other's lines. Never throws. */
export function appendPhaseRecord(
  record: object,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): void {
  try {
    const file = phaseLogFile(record, env, cwd);
    if (!file) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(record)}\n`);
  } catch {
    // Diagnostics must not change the result of the operation.
  }
}
