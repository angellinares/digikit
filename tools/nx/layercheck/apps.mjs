// Rule `apps`: an app has no `[[op]]` and no `[[claim]]`: it never patches the firmware.
import { classify, rel } from './modules.mjs';
import { lineOf, violation } from './violation.mjs';

const nonEmpty = (v) => (Array.isArray(v) ? v.length > 0 : v !== undefined && v !== null && Object.keys(v).length > 0);

export function checkApps(root, mods) {
  const out = [];
  for (const m of mods) {
    if (classify(root, m) !== 'core' || m.mod.role !== 'app') continue;
    for (const table of ['op', 'claim']) {
      if (nonEmpty(m.manifest[table])) {
        out.push(
          violation(
            `${rel(root, m.dir)}/module.toml:${lineOf(m.text, `[[${table}]]`)}`,
            'apps',
            `the app ${m.id} has [[${table}]]: it patches the firmware itself`,
            'let an adapter own the hook and call the app through an optional symbol (dk_app_*)',
          ),
        );
      }
    }
  }
  return out;
}
