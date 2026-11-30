// Crate-relative paths of Rust source: `use` trees, inline paths, module paths, items behind `#[cfg(test)]` and the items a file declares.
import { rustWithoutComments, isRuntimeTestFile, rustFiles } from './rust-text.mjs';
import { readFileSync } from 'node:fs';

export const USE = /\buse\s+([^;]+);/g;
const PATH = /(?<![\w:])(crate|package|self|super)((?:::\w+)+)/g;
export const TYPE_KINDS = new Set(['struct', 'enum', 'type', 'trait', 'union']);
const DECL =
  /^[ \t]*(?:pub(?:\([^)]*\))?[ \t]+)?(?:(?:const|unsafe|async)[ \t]+)*(?:extern[ \t]+"[^"]*"[ \t]+)?(struct|enum|type|trait|union|fn|const|static)[ \t]+(?:mut[ \t]+)?([A-Za-z_]\w*)/gm;
const CFG_TEST = /^\s*#\[cfg\((?:all\()?test[,)]/;
const STRING = /"(?:\\.|[^"\\])*"/g;
const CHAR = /'(?:\\.|[^'\\])'/g;
const ATTR_LINE = /^\s*#\[/;

const blank = (s) => s.replace(/[^\n]/g, ' ');
const segments = (s) =>
  s
    .split('::')
    .map((x) => x.trim())
    .filter(Boolean);

/** The paths of a `use` tree: `a::{b, c::D}` gives [a, b] and [a, c, D]; `self` and `*` end a path. */
export function expandUseTree(tree) {
  tree = tree.trim();
  const brace = tree.indexOf('{');
  if (brace < 0) return [segments(tree.split(' as ')[0])];
  const prefix = segments(tree.slice(0, brace));
  let depth = 0;
  let start = brace + 1;
  const parts = [];
  for (let i = brace + 1; i < tree.length; i++) {
    const c = tree[i];
    if (c === '{') depth++;
    else if (c === '}') {
      if (depth === 0) {
        parts.push(tree.slice(start, i));
        break;
      }
      depth--;
    } else if (c === ',' && depth === 0) {
      parts.push(tree.slice(start, i));
      start = i + 1;
    }
  }
  const out = [];
  for (const part of parts) if (part.trim()) for (const p of expandUseTree(part)) out.push([...prefix, ...p]);
  return out;
}

/** The module path of a source file of the runtime crate: `package/files.rs` is [package, files], `a/mod.rs` is [a], `lib.rs` is []. */
export function modulePath(r) {
  const parts = r.replace(/\.[^./]*$/, '').split('/');
  if (parts.length > 0 && ['mod', 'lib'].includes(parts[parts.length - 1])) parts.pop();
  return parts;
}

/** A path from `crate`, `self`, `super` (any chain) or a bare `package` as segments below the crate root; [] when it climbs out of the crate. */
function resolveRelative(segs, mod) {
  if (segs.length === 0) return [];
  if (segs[0] === 'crate') return segs.slice(1);
  if (segs[0] === 'package') return segs;
  if (segs[0] === 'self' || segs[0] === 'super') {
    const base = [...mod];
    let i = 0;
    while (i < segs.length && (segs[i] === 'self' || segs[i] === 'super')) {
      if (segs[i] === 'super') {
        if (base.length === 0) return [];
        base.pop();
      }
      i++;
    }
    return [...base, ...segs.slice(i)];
  }
  return [];
}

const lineAt = (text, index) => text.slice(0, index).split('\n').length;

/** Every path of `text` that starts with `crate`, `self`, `super` or `package`, as `{ line, segs }` (segments below the crate root), from `use` trees and inline paths. */
export function cratePaths(text, mod = []) {
  const found = [];
  const add = (line, path) => {
    while (path.length > 0 && ['self', '*'].includes(path[path.length - 1])) path = path.slice(0, -1);
    if (path.length > 0 && ['crate', 'package', 'self', 'super'].includes(path[0])) {
      const segs = resolveRelative(path, mod);
      if (segs.length > 0) found.push({ line, segs });
    }
  };
  for (const m of text.matchAll(USE)) {
    const line = lineAt(text, m.index);
    for (const path of expandUseTree(m[1])) add(line, path);
  }
  const inline = text.replace(USE, blank);
  for (const m of inline.matchAll(PATH)) {
    add(lineAt(inline, m.index), [m[1], ...m[2].split('::').filter(Boolean)]);
  }
  return found;
}

/** The `{` and `}` of a line outside string and char literals. */
function bracesOf(line) {
  line = line.replace(STRING, '""').replace(CHAR, "''");
  return [line.split('{').length - 1, line.split('}').length - 1];
}

/** The lines with every item behind `#[cfg(test)]` or `#[cfg(all(test, ..))]` blanked (line numbers kept), also when the attribute and the item share a line. */
export function withoutTestItems(lines) {
  const out = [...lines];
  let i = 0;
  while (i < lines.length) {
    if (!CFG_TEST.test(lines[i])) {
      i++;
      continue;
    }
    const start = i;
    const first = lines[i].includes(']') ? lines[i].slice(lines[i].indexOf(']') + 1) : '';
    let j = i;
    let text = first;
    while (!text.trim() || ATTR_LINE.test(text)) {
      j++;
      if (j >= lines.length) break;
      text = lines[j];
    }
    let depth = 0;
    let seen = false;
    let end = j;
    while (end < lines.length) {
      const body = end !== start ? lines[end] : first;
      const [opens, closes] = bracesOf(body);
      depth += opens - closes;
      seen = seen || opens > 0;
      if ((seen && depth <= 0) || (!seen && depth === 0 && body.trimEnd().endsWith(';'))) break;
      end++;
    }
    for (let k = start; k <= Math.min(end, lines.length - 1); k++) out[k] = '';
    i = end + 1;
  }
  return out;
}

/** The text with the lines blanked that lie inside braces (top-level declarations stay; line numbers kept). */
function moduleLevel(text) {
  let depth = 0;
  return text
    .split('\n')
    .map((line) => {
      const keep = depth === 0 ? line : '';
      const [opens, closes] = bracesOf(line);
      depth += opens - closes;
      return keep;
    })
    .join('\n');
}

/** The items declared at the top level of the runtime crate's files (test files and items behind `#[cfg(test)]` left out):
 * `{ key: 'a::b::Name', last: 'Name', kind }` per module path plus name, the first declaration winning. */
export function declaredItems(root, base) {
  const items = new Map();
  for (const { path, r } of rustFiles(root, base)) {
    if (isRuntimeTestFile(r)) continue;
    const lines = readFileSync(path, 'utf8').split('\n');
    const text = moduleLevel(rustWithoutComments(withoutTestItems(lines).join('\n')));
    const mod = modulePath(r);
    for (const m of text.matchAll(DECL)) {
      const key = [...mod, m[2]].join('::');
      if (!items.has(key)) items.set(key, { key, last: m[2], kind: m[1] });
    }
  }
  return items;
}

/** True when the path names a type or something of it (an associated function, an enum variant): some prefix resolves to a type declaration.
 * A path whose prefixes resolve to no declaration (a re-export) is looked up by the name of its segments in the whole crate when that name is declared once. */
export function namesAType(segs, items) {
  let hit = false;
  for (let i = 1; i <= segs.length; i++) {
    const item = items.get(segs.slice(0, i).join('::'));
    if (item && TYPE_KINDS.has(item.kind)) return true;
    hit = hit || item !== undefined;
  }
  if (hit) return false;
  for (const seg of segs) {
    const kinds = [...items.values()].filter((v) => v.last === seg).map((v) => v.kind);
    if (kinds.some((k) => TYPE_KINDS.has(k)) && kinds.every((k) => TYPE_KINDS.has(k))) return true;
  }
  return false;
}

/** The names `lib.rs` brings into the crate root with `use`, resident names too; a `use package::...` alias names package code and is left out. */
export function reexportedNames(libText) {
  const names = new Set();
  if (libText === null) return names;
  const text = rustWithoutComments(libText);
  for (const m of text.matchAll(USE)) {
    for (const path of expandUseTree(m[1])) {
      if (
        path.length > 0 &&
        !['package', 'crate', 'self', 'super', 'core', 'std', 'alloc'].includes(path[0]) &&
        !path[0].startsWith('dkrt')
      ) {
        const last = path[path.length - 1];
        if (last !== '*' && last !== 'self') names.add(last);
      }
    }
  }
  return names;
}

export { blank };
