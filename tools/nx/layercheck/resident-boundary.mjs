// Rules `boundary-hook`, `boundary-table`, `boundary-abi`: resident code reaches package code only through the hooks module, package code reaches resident code
// only through the resident table, and types that cross live in the abi crate (docs/plans/resident-core-and-system-package.md, section 4).
// Resident code is the runtime crate outside `package/`; package code is `package/`. Host-test files and inline test modules are not read.
// Exemptions: `hooks.rs` may call package functions and `package/resident.rs` may name resident functions, but neither may name a type of the other side;
// `lib.rs` is read except its `mod` lines.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  blank,
  cratePaths,
  declaredItems,
  modulePath,
  namesAType,
  reexportedNames,
  withoutTestItems,
} from './rust-paths.mjs';
import { RT_SRC, isDir, isFile, isRuntimeTestFile, rustFiles, rustWithoutComments } from './rust-text.mjs';
import { violation } from './violation.mjs';

const HOOKS_FILE = 'hooks.rs';
const TABLE_FILE = 'package/resident.rs';
const HOOK_HINT =
  'call the package through a hook of `hooks.rs` (a function pointer the package fills at entry; null keeps the stock behaviour)';
const TABLE_HINT =
  'reach the resident code through a row of the resident table (`package/resident.rs`); the package names no resident module itself';
const ABI_HINT = 'move the type to the abi crate (runtime/core/abi) and name it as `dkrt_abi::...` on both sides';
const MOD_LINE = /^[ \t]*(?:pub(?:\([^)]*\))?[ \t]+)?mod[ \t]+\w+[ \t]*;/gm;
// `use package::loader;` in lib.rs: the crate-root name `optional_imports!` expands to, not a call.
const ALIAS_LINE = /^[ \t]*(?:pub(?:\([^)]*\))?[ \t]+)?use[ \t]+package::\w+[ \t]*;/gm;
const PATH_MOD = /#\[path[ \t]*=[ \t]*"[^"]+"\]\s*(?:pub(?:\([^)]*\))?[ \t]+)?mod[ \t]+(\w+)[ \t]*;/g;

/** The names of the resident side: root files and folders other than `package`, root items, `lib.rs` re-exports and `#[path]` modules. */
function residentNames(src, items) {
  const names = new Set();
  const entries = readdirSync(src, { withFileTypes: true });
  for (const e of entries) {
    if (e.isFile() && e.name.endsWith('.rs')) {
      const stem = e.name.slice(0, -3);
      if (stem !== 'lib' && stem !== 'package') names.add(stem);
    } else if (e.isDirectory() && e.name !== 'package') names.add(e.name);
  }
  for (const v of items.values()) if (v.key.indexOf('::') < 0) names.add(v.last);
  const libPath = join(src, 'lib.rs');
  const lib = isFile(libPath) ? readFileSync(libPath, 'utf8') : null;
  for (const n of reexportedNames(lib)) names.add(n);
  if (lib !== null) for (const m of lib.matchAll(PATH_MOD)) names.add(m[1]);
  return names;
}

export function checkResidentBoundary(root) {
  const src = join(root, RT_SRC);
  if (!isDir(src)) return [];
  const items = declaredItems(root, RT_SRC);
  const resident = residentNames(src, items);
  const out = [];
  for (const { path, r } of rustFiles(root, RT_SRC)) {
    if (isRuntimeTestFile(r)) continue;
    const inPackage = r.split('/')[0] === 'package';
    const lines = readFileSync(path, 'utf8').split('\n');
    let text = rustWithoutComments(withoutTestItems(lines).join('\n'));
    if (r === 'lib.rs') for (const re of [MOD_LINE, ALIAS_LINE]) text = text.replace(re, blank);
    const seen = new Set();
    for (const { line, segs } of cratePaths(text, modulePath(r))) {
      const isType = namesAType(segs, items);
      let crossing;
      let allowed;
      let target;
      if (inPackage) {
        if (!resident.has(segs[0])) continue;
        crossing = `package code names crate::${segs.join('::')}`;
        allowed = r === TABLE_FILE && !isType;
        target = 'package';
      } else {
        if (segs[0] !== 'package') continue;
        crossing = `resident code names crate::${segs.join('::')}`;
        allowed = r === HOOKS_FILE && !isType;
        target = 'resident';
      }
      const key = `${line}\0${crossing}`;
      if (allowed || seen.has(key)) continue;
      seen.add(key);
      let rule;
      let hint;
      if (isType) [rule, hint] = ['boundary-abi', ABI_HINT];
      else if (target === 'package') [rule, hint] = ['boundary-table', TABLE_HINT];
      else [rule, hint] = ['boundary-hook', HOOK_HINT];
      out.push(violation(`${RT_SRC}/${r}:${line}`, rule, crossing, hint));
    }
  }
  return out;
}
