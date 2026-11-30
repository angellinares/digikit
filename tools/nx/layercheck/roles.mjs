// Rule `roles`: each image module has `role` in [module], and the role fits its runtime/ or services/ folder.
import { classify, rel } from './modules.mjs';
import { lineOf, violation } from './violation.mjs';

// The moved folders keep their manifest roles.
export const FOLDER_ROLES = [
  ['runtime/core', 'runtime'],
  ['runtime/platform/expansion', 'installer'],
  ['runtime/platform', 'adapter'],
  ['runtime/apps', 'app'],
  ['tests/fixtures/modules/dsp-stereo-proof', 'adapter'],
  ['tests/fixtures/modules/file-catalog-proof', 'adapter'],
  ['tests/fixtures/modules/storage-fault-proof', 'adapter'],
];

export function checkRoles(root, mods) {
  const out = [];
  for (const m of mods) {
    if (classify(root, m) !== 'core') continue;
    const r = rel(root, m.dir);
    const parts = r.split('/');
    const folder = FOLDER_ROLES.find(([f]) => r === f || r.startsWith(`${f}/`))?.[0] ?? r;
    let want = FOLDER_ROLES.find(([f]) => f === folder)?.[1];
    // The neutral service crate contains a separate module at services/NAME/dks.
    if (parts.length === 3 && parts[0] === 'services' && parts[2] === 'dks') want = 'service';
    const where = `${r}/module.toml:${lineOf(m.text, 'category', 1)}`;
    const have = m.mod.role;
    if (want === undefined) {
      out.push(
        violation(
          where,
          'roles',
          `${m.id} sits in ${r}, which is no role folder`,
          'move it to a role folder under runtime/ or services/',
        ),
      );
    } else if (have === undefined) {
      out.push(
        violation(
          where,
          'roles',
          `${m.id} has no \`role\` in [module]`,
          `add role = "${want}" (the role of the folder ${folder})`,
        ),
      );
    } else if (have !== want) {
      out.push(
        violation(
          `${r}/module.toml:${lineOf(m.text, 'role', 1)}`,
          'roles',
          `${m.id} has role = "${have}" but sits in ${folder}/, whose role is "${want}"`,
          `set role = "${want}" or move the module to the folder of role "${have}"`,
        ),
      );
    }
  }
  return out;
}
