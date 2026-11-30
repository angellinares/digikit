// The ported layer rules (tools/nx/layercheck/) on small fixture trees: de-naming (the cases of the Python boundary tests), roles,
// spans, apps and imports.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkApps } from '../layercheck/apps.mjs';
import { checkDeNaming } from '../layercheck/de-naming.mjs';
import { checkImports } from '../layercheck/imports.mjs';
import { loadModules } from '../layercheck/modules.mjs';
import { checkRoles } from '../layercheck/roles.mjs';
import { checkSpans } from '../layercheck/spans.mjs';

const dirs = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tree(files) {
  const root = mkdtempSync(join(tmpdir(), 'layercheck-'));
  dirs.push(root);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  return root;
}

const manifest = (id, extra = '') => `[module]\nid = "${id}"\n${extra}`;

describe('de-naming', () => {
  const hits = (files) => checkDeNaming(tree({ 'services/fx/keep': '', ...files })).map((v) => v.where.split(':')[0]);

  it('sees a name after slashes inside a string', () => {
    expect(
      hits({
        'runtime/platform/x/src/a.rs': 'const U: &str = "http://x"; const P: &str = "services/fx/dks";\n',
        'runtime/platform/x/src/b.rs': "// services/fx/ in a comment\nconst Q: char = '\"'; /* services/fx/ */\n",
      }),
    ).toEqual(['runtime/platform/x/src/a.rs']);
  });

  it('reads a pipe as a comment in ColdFire and as bit-or in SHARC', () => {
    expect(
      hits({
        'runtime/platform/x/src/cf/a.s': '| services/fx/ is a gas comment\n',
        'runtime/platform/x/src/dsp/b.s': 'r0 = r1 | services/fx/;\n',
        'runtime/platform/x/src/dsp/c.inc': '// services/fx/ comment\n',
      }),
    ).toEqual(['runtime/platform/x/src/dsp/b.s']);
  });

  it('skips tests, allowed files and other json, and flags a requires outside runtime/', () => {
    const root = tree({
      'services/fx/keep': '',
      'runtime/platform/x/tests/a.rs': 'x = "services/fx/";\n',
      'runtime/core/project.json': '"services/fx/"\n',
      'runtime/platform/x/data.json': '"services/fx/"\n',
      'runtime/platform/x/module.toml': manifest('platform/x', 'requires = ["core/a", "fx/b"]\n'),
      'runtime/core/module.toml': manifest('core/a'),
    });
    expect(checkDeNaming(root).map((v) => v.text)).toEqual([
      'runtime/platform/x/module.toml:3: de-naming: `requires` names fx/b, which is not a module under runtime/. ' +
        'Instead: a runtime module requires only runtime modules.',
    ]);
  });
});

describe('roles', () => {
  it('flags a missing, a wrong and an unplaced role', () => {
    const root = tree({
      'runtime/core/module.toml': manifest('core/a', 'category = "core"\n'),
      'runtime/apps/b/module.toml': manifest('apps/b', 'category = "core"\nrole = "adapter"\n'),
      'runtime/other/module.toml': manifest('other/c', 'category = "core"\nrole = "app"\n'),
      'runtime/platform/ok/module.toml': manifest('platform/ok', 'category = "core"\nrole = "adapter"\n'),
      'services/fx/dks/module.toml': manifest('fx/dks', 'category = "core"\nrole = "service"\n'),
    });
    expect(checkRoles(root, loadModules(root)).map((v) => v.text)).toEqual([
      'runtime/apps/b/module.toml:4: roles: apps/b has role = "adapter" but sits in runtime/apps/, whose role is "app". ' +
        'Instead: set role = "app" or move the module to the folder of role "adapter".',
      'runtime/core/module.toml:3: roles: core/a has no `role` in [module]. ' +
        'Instead: add role = "runtime" (the role of the folder runtime/core).',
      'runtime/other/module.toml:3: roles: other/c sits in runtime/other, which is no role folder. ' +
        'Instead: move it to a role folder under runtime/ or services/.',
    ]);
  });
});

describe('spans', () => {
  it('flags content modules and apps, not other core modules', () => {
    const span = 'DK_SPAN_' + 'BEGIN(x);\n';
    const root = tree({
      'modules/fx/a/b/module.toml': manifest('a/b'),
      'modules/fx/a/b/src/x.c': `int f(void);\n${span}`,
      'runtime/apps/ui/module.toml': manifest('apps/ui', 'category = "core"\nrole = "app"\n'),
      'runtime/apps/ui/src/y.c': span,
      'runtime/platform/p/module.toml': manifest('platform/p', 'category = "core"\nrole = "adapter"\n'),
      'runtime/platform/p/src/z.c': span,
    });
    expect(checkSpans(root, loadModules(root)).map((v) => v.where)).toEqual([
      'modules/fx/a/b/src/x.c:2',
      'runtime/apps/ui/src/y.c:1',
    ]);
  });
});

describe('apps', () => {
  it('flags an app with an op or a claim', () => {
    const root = tree({
      'runtime/apps/a/module.toml': manifest('apps/a', 'category = "core"\nrole = "app"\n[[op]]\nx = 1\n'),
      'runtime/platform/p/module.toml': manifest('platform/p', 'category = "core"\nrole = "adapter"\n[[op]]\nx = 1\n'),
    });
    expect(checkApps(root, loadModules(root)).map((v) => v.text)).toEqual([
      'runtime/apps/a/module.toml:5: apps: the app apps/a has [[op]]: it patches the firmware itself. ' +
        'Instead: let an adapter own the hook and call the app through an optional symbol (dk_app_*).',
    ]);
  });
});

describe('imports', () => {
  it('matches ui.h, sdk.toml and the runtime optional list', () => {
    const root = tree({
      'sdk/sdk.toml':
        '[[import]]\nname = "dk_ui_a"\nrequires = "core/ui"\n[[import]]\nname = "dk_ui_gone"\nrequires = "core/ui"\n',
      'sdk/include/dk/platform/ui.h': 'void dk_ui_a(int x);\nvoid dk_ui_new(int x);\ntypedef void (*dk_ui_t)(void);\n',
      'runtime/core/module.toml': '[[object]]\noptional = ["dk_ui_a"]\n',
    });
    expect(checkImports(root).map((v) => v.text)).toEqual([
      'sdk/include/dk/platform/ui.h:2: imports: dk_ui_new is declared in <dk/platform/ui.h> but is no [[import]] of sdk/sdk.toml with requires = "core/ui". ' +
        'Instead: add the [[import]] (with sig and absent), so a content module can call it.',
      'sdk/sdk.toml:5: imports: dk_ui_gone is an import of core/ui but <dk/platform/ui.h> does not declare it. ' +
        'Instead: declare it in <dk/platform/ui.h> or remove the [[import]].',
      "runtime/core/module.toml:2: imports: dk_ui_gone is an import of another module but is not in the runtime's optional list. " +
        'Instead: add it to `optional`, or patchkit cannot link the runtime when that module is missing.',
    ]);
  });
});
