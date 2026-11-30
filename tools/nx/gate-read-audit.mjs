// The gate's passive read audit (docs/TESTING.md "Read audit"): every device-test run of a gate command records its reads under
// <trace dir>/reads (tests/regression/read-audit-setup.ts, switched on by DIGI_READ_AUDIT), and after the command tools/nx/read-audit.mjs compares them
// with the cache keys. Report only by default: a gap prints but does not fail the gate. DIGI_GATE_READ_AUDIT=fail makes a gap fail it; =0 turns the step off.
// A task that replayed from the Nx cache ran no test and records nothing.
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/** `off`, `warn` (the default) or `fail`, from DIGI_GATE_READ_AUDIT. A DIGI_READ_AUDIT set by hand is the user's own recording: the gate leaves it alone. */
export function readAuditMode(env = process.env) {
  if (env.DIGI_READ_AUDIT) return 'off';
  const value = env.DIGI_GATE_READ_AUDIT;
  if (value === '0') return 'off';
  return value === 'fail' ? 'fail' : 'warn';
}

/** The recording directory of a gate command and the environment that switches the recording on, or undefined when the step is off. */
export function readAuditRecording(traceDir, env = process.env) {
  if (readAuditMode(env) === 'off') return undefined;
  const dir = join(traceDir, 'reads');
  return { dir, env: { DIGI_READ_AUDIT: dir } };
}

/** The arguments of the comparison after the command (`node ...`), or undefined when it recorded nothing. */
export function readAuditComparison(recording, mode, exists = existsSync, list = readdirSync) {
  if (!recording || !exists(recording.dir) || !list(recording.dir).some((name) => name.endsWith('.json')))
    return undefined;
  return ['tools/nx/read-audit.mjs', recording.dir, '--compact', ...(mode === 'fail' ? [] : ['--warn-only'])];
}
