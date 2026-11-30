// Rule `kind-free`: the core (the runtime crate and the abi crate) names no machine or effect.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'smol-toml';
import { HANDLER_FILES, RT_ABI_SRC, RT_SRC, rustFiles, rustWithoutComments } from './rust-text.mjs';
import { splitlines, violation } from './violation.mjs';

const HINT =
  'the machines or the fx service owns it (services/machines, fx): the core runs the generic part and calls the service through `Service` or `CoreApi`';
// The host-test files of `handlers/` (its other files, if any, are scanned).
const TEST_FILES = [
  'package/handlers/tests.rs',
  'package/handlers/lfo_tests.rs',
  'package/handlers/fx_fixture.rs',
  'package/handlers/dks_decls.rs',
];

/** The builder calls of the services machines and fx: their `provided` imports in the sdk/sdk.toml of `root`.
 * An import with `wrapper = "fw"` (`dk_param_get`, `dk_param_set`) reads a value, it builds nothing. */
function builders(root) {
  const sdk = parse(readFileSync(join(root, 'sdk/sdk.toml'), 'utf8'));
  return sdk.import
    .filter((i) => i.provided && ['machines', 'fx'].includes(i.service) && i.wrapper !== 'fw')
    .map((i) => i.name);
}

/** What the core does not name: builder calls, their record kinds, the adapters' tables and the registry state. */
const kindFree = (root) =>
  new RegExp(
    `\\b(?:${builders(root).join('|')}|KIND_MACHINE|KIND_PARAM|KIND_PAGE|KIND_ACTION|KIND_NATIVE_PAGE|KIND_NATIVE_PAGE_V2|KIND_EFFECT|KINDS_MACHINES|KINDS_FX` +
      `|rows_info|mf_native_\\w+|RegState|DKRT_REG|DKRT_ASSIGN)\\b`,
  );

/** A host-test file of the runtime crate: `tests.rs`, `*_tests.rs`, a `tests/` folder, the fakes and the test lock. */
function isRuntimeTestFile(r) {
  const parts = r.split('/');
  const name = parts[parts.length - 1];
  return (
    parts.includes('tests') ||
    name === 'tests.rs' ||
    name.endsWith('_tests.rs') ||
    name.startsWith('fake_') ||
    name === 'test_lock.rs'
  );
}

/** The lines with the body of each inline `#[cfg(test)] mod name { ... }` block blanked (braces matched; line numbers kept). */
function withoutTestModules(lines) {
  const out = [...lines];
  const count = (s, ch) => s.split(ch).length - 1;
  for (let i = 0; i < lines.length; i++) {
    if (
      lines[i].trim() === '#[cfg(test)]' &&
      i + 1 < lines.length &&
      /^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+\w+\s*\{/.test(lines[i + 1])
    ) {
      let depth = 0;
      let j = i + 1;
      while (j < lines.length) {
        depth += count(lines[j], '{') - count(lines[j], '}');
        out[j] = '';
        if (depth <= 0) break;
        j++;
      }
      out[i] = '';
      i = j;
    }
  }
  return out;
}

export function checkKindFree(root) {
  const out = [];
  const pattern = kindFree(root);
  for (const base of [RT_SRC, RT_ABI_SRC]) {
    for (const { path, r } of rustFiles(root, base)) {
      const parts = r.split('/');
      const name = parts[parts.length - 1];
      if (base === RT_SRC && (HANDLER_FILES.includes(r) || TEST_FILES.includes(r) || isRuntimeTestFile(r))) continue;
      if (base === RT_ABI_SRC && r === 'keys.rs') continue; // the header table's key groups: the .dkm format the core parses for the planner and the commit
      if (base === RT_ABI_SRC && (name.startsWith('gen_') || name === 'tests.rs' || parts.includes('tests'))) continue;
      withoutTestModules(splitlines(rustWithoutComments(readFileSync(path, 'utf8')))).forEach((line, i) => {
        const m = pattern.exec(line);
        if (m) out.push(violation(`${base}/${r}:${i + 1}`, 'kind-free', `the core names ${m[0]}`, HINT));
      });
    }
  }
  return out;
}
