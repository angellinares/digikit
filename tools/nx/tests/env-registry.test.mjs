// The env-registry rules: which names a source mentions, which the registry accepts, and the line a failure reports.
// The fixture names are built from parts, so the check's own scan of this file sees no quoted DIGI_/SHARC_ literal.
import { describe, expect, it } from 'vitest';
import { namesInSources, report } from '../env-registry.mjs';

const D = 'DIGI';
const S = 'SHARC';
const registry = {
  vars: { [`${D}_KNOWN`]: { owner: 'x', purpose: 'y' } },
  prefixes: { [`${D}_DYN_`]: 'built at run time' },
  not_env: { [`${S}_LOOKALIKE`]: 'a label' },
};
const found = (text) => namesInSources(['a.ts'], () => text);

describe('env registry', () => {
  it('reports an unlisted name at its first mention', () => {
    const lines = report(found(`const a = 1;\nx("${D}_NEW"); y('${D}_NEW');\n`), registry);
    expect(lines).toEqual([
      `a.ts:2: env-registry: ${D}_NEW is not in config/env-registry.json. ` +
        'Instead: add it with an owner and a purpose (or to `prefixes` / `not_env`).',
    ]);
  });

  it('accepts a listed name, a prefixed name and a not_env name', () => {
    expect(report(found(`"${D}_KNOWN" \`${D}_DYN_ABC\` '${S}_LOOKALIKE'`), registry)).toEqual([]);
  });

  it('counts only quoted literals of both prefixes, lists them sorted', () => {
    const lines = report(found(`${D}_BARE; "${S}_B"; "${D}_A"; "digi_lower"`), registry);
    expect(lines.map((l) => l.split(' ')[2])).toEqual([`${D}_A`, `${S}_B`]);
  });

  it('skips a file that cannot be read', () => {
    expect(namesInSources(['gone.ts'], () => undefined).size).toBe(0);
  });
});
