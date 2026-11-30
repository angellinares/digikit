// Rule `arrows`: services see only `core_api` of the core and no other service; the core sees services only in handlers.rs.
import { readFileSync } from 'node:fs';
import { ARROW_CORE_HINT, HANDLER_FILES, RT_SRC, lineAt, rustFiles, rustWithoutComments } from './rust-text.mjs';
import { violation } from './violation.mjs';

const CRATE_REF = /\bcrate::(?:\{([^}]*)\}|([A-Za-z_]\w*)(?:::([A-Za-z_]\w*))?)/g;
const BARE_SERVICES = /(?<![\w:])services::/g;
const SERVICE_HINT =
  'call the core through CoreApi (crate::core_api) and take pure types from dkrt-abi; a service reaches another service through the core ' +
  '(a handler or a link function), never directly';

export function checkArrows(root) {
  const out = [];
  for (const { path, r } of rustFiles(root, RT_SRC)) {
    const parts = r.split('/');
    const text = rustWithoutComments(readFileSync(path, 'utf8'));
    const own = parts[0] === 'services' && parts.length > 2 ? parts[1] : null;
    const isTest = parts[parts.length - 1] === 'tests.rs' || parts.includes('tests');
    if (own === null && parts[0] === 'services') continue; // services/mod.rs: the list of service folders
    for (const m of text.matchAll(CRATE_REF)) {
      const where = `${RT_SRC}/${r}:${lineAt(text, m.index)}`;
      const names =
        m[1] !== undefined
          ? m[1]
              .split(',')
              .filter((n) => n.trim())
              .map((n) => [...n.trim().split('::'), ''].slice(0, 2))
          : [[m[2], m[3] || '']];
      for (const [first, second] of names) {
        if (own !== null) {
          if (first === 'services' && second !== own) {
            out.push(violation(where, 'arrows', `service ${own} names ${first}::${second || '*'}`, SERVICE_HINT));
          } else if (first !== 'services' && first !== 'core_api' && !isTest) {
            out.push(violation(where, 'arrows', `service ${own} names core module crate::${first}`, SERVICE_HINT));
          }
        } else if (first === 'services' && !HANDLER_FILES.includes(r)) {
          out.push(violation(where, 'arrows', `the core names crate::services::${second || '*'}`, ARROW_CORE_HINT));
        }
      }
    }
    if (own === null && !HANDLER_FILES.includes(r)) {
      for (const m of text.matchAll(BARE_SERVICES)) {
        out.push(
          violation(`${RT_SRC}/${r}:${lineAt(text, m.index)}`, 'arrows', 'the core names services::', ARROW_CORE_HINT),
        );
      }
    }
  }
  return out;
}
