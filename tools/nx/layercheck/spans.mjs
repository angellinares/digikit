// Rule `spans`: content modules and apps do not measure spans; the dispatcher of each kind does (docs/plans/sdk.md section 9).
import { readFileSync } from 'node:fs';
import { classify, moduleSources, rel } from './modules.mjs';
import { splitlines, violation } from './violation.mjs';

const SPAN = /\bDK_SPAN_(?:BEGIN|END)\b/;

export function checkSpans(root, mods) {
  const out = [];
  for (const m of mods) {
    if (classify(root, m) === 'core' && m.mod.role !== 'app') continue;
    for (const f of moduleSources(m)) {
      splitlines(readFileSync(f, 'utf8')).forEach((line, i) => {
        if (SPAN.test(line)) {
          out.push(
            violation(
              `${rel(root, f)}:${i + 1}`,
              'spans',
              `${m.id} uses DK_SPAN_*`,
              'leave the measurement to the service that owns the kind: its dispatcher already takes a span around each call of a module',
            ),
          );
        }
      });
    }
  }
  return out;
}
