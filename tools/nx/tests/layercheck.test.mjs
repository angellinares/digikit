// The ported layer rules (tools/nx/layercheck/) on small fixture trees: de-naming (the cases of the Python boundary tests), roles,
// spans, apps, imports and the Rust text scans (arrows, platform, service-crates, kind-free) and the resident boundary.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkApps } from '../layercheck/apps.mjs';
import { checkArrows } from '../layercheck/arrows.mjs';
import { checkDeNaming } from '../layercheck/de-naming.mjs';
import { checkImports } from '../layercheck/imports.mjs';
import { checkKindFree } from '../layercheck/kind-free.mjs';
import { loadModules } from '../layercheck/modules.mjs';
import { checkPlatform } from '../layercheck/platform.mjs';
import { checkResidentBoundary } from '../layercheck/resident-boundary.mjs';
import { checkRoles } from '../layercheck/roles.mjs';
import { checkServiceCrates } from '../layercheck/service-crates.mjs';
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

const RT = 'runtime/core/src/rs/src';
// Fixture text the checks would flag, built from parts so this file does not hold it whole.
const FW = 'dkfw' + '::call();\n';
const SVC_PATH = 'crate::serv' + 'ices::fx';

describe('arrows', () => {
  it('flags a service naming a core module or another service, and the core naming services outside handlers', () => {
    const root = tree({
      [`${RT}/services/fx/a.rs`]: `use crate::core_api::X;\nuse crate::${'serv' + 'ices'}::fx::Y;\nuse crate::${'serv' + 'ices'}::lfo::Z;\nuse crate::state::S;\n`,
      [`${RT}/services/fx/tests.rs`]: 'use crate::state::S;\n',
      [`${RT}/services/mod.rs`]: `use ${SVC_PATH};\n`,
      [`${RT}/package/handlers.rs`]: `use ${SVC_PATH};\n`,
      [`${RT}/core.rs`]: `use ${SVC_PATH};\nlet a = ${'serv' + 'ices'}::fx::f();\n// ${SVC_PATH}\n`,
    });
    expect(checkArrows(root).map((v) => v.text.split(': arrows: ')[0] + ': ' + v.message)).toEqual([
      `${RT}/core.rs:1: the core names crate::services::fx`,
      `${RT}/core.rs:2: the core names services::`,
      `${RT}/services/fx/a.rs:3: service fx names services::lfo`,
      `${RT}/services/fx/a.rs:4: service fx names core module crate::state`,
    ]);
  });

  it('reads a brace list and passes a tree without the runtime crate', () => {
    const root = tree({ [`${RT}/services/fx/a.rs`]: 'use crate::{core_api, state};\n' });
    expect(checkArrows(root).map((v) => v.message)).toEqual(['service fx names core module crate::state']);
    expect(checkArrows(tree({ 'x/y': '' }))).toEqual([]);
  });
});

describe('platform', () => {
  const adapter = 'impl dkrt_abi::fw::Fw for Real {}\n';

  it('flags firmware calls and device compares outside the L1 files and a nested fw.rs', () => {
    const root = tree({
      [`${RT}/platform.rs`]: FW,
      [`${RT}/fw.rs`]: adapter + FW,
      [`${RT}/a.rs`]: `${FW}if device() == 1 {}\n// ${FW}`,
      [`${RT}/b/fw.rs`]: adapter,
    });
    expect(checkPlatform(root).map((v) => `${v.where} ${v.message}`)).toEqual([
      `${RT}/a.rs:1 the runtime names the firmware crate dkfw outside platform.rs`,
      `${RT}/a.rs:2 the runtime compares the device id outside platform.rs`,
      `${RT}/b/fw.rs:1 an adapter file fw.rs below the source root of the runtime`,
    ]);
  });

  it('flags an adapter that implements nothing and a hook the runtime installs itself', () => {
    const root = tree({
      [`${RT}/fw.rs`]: 'fn x() {}\n',
      'runtime/core/module.toml': '[module]\nid = "core/a"\n[[op]]\nhook = "ui.loop"\n',
    });
    expect(checkPlatform(root).map((v) => v.text)).toEqual([
      'runtime/core/module.toml:4: platform: the runtime installs the firmware hook ui.loop itself. ' +
        'Instead: put the hook and its trampoline in the platform adapter (runtime/platform/platform); the runtime exports the function it calls.',
      `${RT}/fw.rs:1: platform: fw.rs does not implement dkrt_abi::fw::Fw. ` +
        'Instead: fw.rs is exempt from the dkfw rule only as the declared adapter of that interface.',
    ]);
    expect(checkPlatform(tree({ 'x/y': '' }))).toEqual([]);
  });
});

describe('service-crates', () => {
  const cargo = (deps, extra = '') => `[package]\nname = "dkrt-svc-x"\n${extra}[dependencies]\n${deps}`;

  it('allows the listed dependencies and a self dev-dependency', () => {
    const root = tree({
      'services/x/Cargo.toml': `${cargo('dkrt-abi = "1"\n')}[dev-dependencies]\ndkrt-svc-x = "1"\ndkrt-test-support = "1"\n`,
    });
    expect(checkServiceCrates(root)).toEqual([]);
  });

  it('flags a foreign dependency (with its alias) and test fakes in a normal table', () => {
    const root = tree({
      'services/x/Cargo.toml': cargo(
        'other = "1"\nal = { package = "dkrt-link", features = ["fake"] }\ndkrt-test-support = "1"\n',
      ),
      'runtime/core/src/rs/Cargo.toml': '[dependencies]\ndkrt-test-support = "1"\n',
    });
    expect(checkServiceCrates(root).map((v) => v.message)).toEqual([
      'the service crate depends on other ([dependencies])',
      'the service crate depends on dkrt-link (as al) ([dependencies])',
      'the service crate depends on dkrt-test-support ([dependencies])',
      'the fake feature of dkrt-link is a [dependencies] entry',
      'dkrt-test-support is a [dependencies] entry',
      'dkrt-test-support is a [dependencies] entry',
    ]);
  });

  it('flags firmware, device compare and runtime names in a crate, with dks exempt from the firmware rule', () => {
    const root = tree({
      'services/x/Cargo.toml': cargo(''),
      'services/x/src/a.rs': `${FW}if device_id() != 2 {}\nuse dkrt::Core;\n`,
      'services/x/dks/src/fw.rs': FW,
      'services/x/target/gen.rs': FW,
    });
    expect(checkServiceCrates(root).map((v) => `${v.where} ${v.message}`)).toEqual([
      'services/x/src/a.rs:1 the service crate names the firmware crate dkfw',
      'services/x/src/a.rs:2 the service crate compares the device id with a number',
      'services/x/src/a.rs:3 the service crate names the runtime crate',
    ]);
  });

  it('flags a service folder or module in the runtime crate and a service crate named outside the handlers', () => {
    const ref = 'use dkrt_svc_' + 'fx::X;\n';
    const root = tree({
      [`${RT}/services/lfo/a.rs`]: '',
      [`${RT}/services/mod.rs`]: 'pub mod lfo;\n',
      [`${RT}/package/handlers.rs`]: ref,
      [`${RT}/package/handlers/x.rs`]: ref,
      [`${RT}/package/other.rs`]: `${ref}use dkrt_svc_rt::Y;\n`,
    });
    expect(checkServiceCrates(root).map((v) => `${v.where} ${v.message}`)).toEqual([
      `${RT}/services/lfo the service lfo is a folder of the runtime crate`,
      `${RT}/services/mod.rs:1 services/mod.rs declares the service lfo`,
      `${RT}/package/other.rs:1 the core names a service crate outside handlers.rs and gen_services.rs`,
    ]);
  });
});

describe('kind-free', () => {
  const sdk =
    '[[import]]\nname = "dk_add_thing"\nprovided = true\nservice = "fx"\n[[import]]\nname = "dk_param_get"\nprovided = true\nservice = "fx"\nwrapper = "fw"\n';
  const kind = 'KIND_' + 'EFFECT';

  it('flags builders and kinds in the runtime and abi crates, nothing in exempt files, test files or test modules', () => {
    const root = tree({
      'sdk/sdk.toml': sdk,
      [`${RT}/a.rs`]: `fn f() { dk_add_thing(); dk_param_get(); }\nlet k = ${kind}; // ${kind}\n`,
      [`${RT}/b.rs`]: `#[cfg(test)]\nmod t {\n  let k = ${kind};\n  {}\n}\nlet r = RegState::new();\n`,
      [`${RT}/package/handlers.rs`]: kind,
      [`${RT}/package/handlers/tests.rs`]: kind,
      [`${RT}/c_tests.rs`]: kind,
      [`${RT}/fake_x.rs`]: kind,
      'runtime/core/abi/src/lib.rs': `${kind}\n`,
      'runtime/core/abi/src/keys.rs': kind,
      'runtime/core/abi/src/gen_x.rs': kind,
    });
    expect(checkKindFree(root).map((v) => `${v.where} ${v.message}`)).toEqual([
      `${RT}/a.rs:1 the core names dk_add_thing`,
      `${RT}/a.rs:2 the core names ${kind}`,
      `${RT}/b.rs:6 the core names RegState`,
      'runtime/core/abi/src/lib.rs:1 the core names ' + kind,
    ]);
  });

  it('passes a clean tree', () => {
    expect(checkKindFree(tree({ 'sdk/sdk.toml': sdk, [`${RT}/a.rs`]: 'fn f() {}\n' }))).toEqual([]);
  });
});

describe('resident boundary', () => {
  const SRC = 'runtime/core/src/rs/src/';
  const found = (files) => {
    const prefixed = Object.fromEntries(Object.entries(files).map(([k, v]) => [SRC + k, v]));
    return checkResidentBoundary(tree(prefixed)).map((v) => [v.rule, v.where.split('src/').pop().split(':')[0]]);
  };
  const sorted = (a) => [...a].sort((x, y) => `${x}`.localeCompare(`${y}`));

  it('flags resident code reaching package code except through hooks', () => {
    expect(
      found({
        'lib.rs': 'mod package;\nmod tick;\nmod hooks;\n',
        'tick.rs': 'fn t() { crate::package::boot_steps::run(); }\n',
        'hooks.rs': 'use crate::package::entry;\n',
        'package/entry.rs': '',
      }),
    ).toEqual([['boundary-hook', 'tick.rs']]);
  });

  it('lets package code reach resident code only through resident.rs', () => {
    expect(
      found({
        'dlog.rs': '',
        'settings.rs': '',
        'package/files.rs': 'use crate::{dlog, settings::rows};\nuse dkrt_abi::MAX_MODULES;\n',
        'package/resident.rs': 'use crate::dlog;\nuse crate::settings::rows;\n',
        'package/loader.rs': 'use crate::package::files;\nuse super::files;\n',
      }),
    ).toEqual([
      ['boundary-table', 'package/files.rs'],
      ['boundary-table', 'package/files.rs'],
    ]);
  });

  it('sends a type that crosses to the abi crate', () => {
    expect(
      sorted(
        found({
          'state.rs': 'pub struct Rec;\npub const REC_MAX: u8 = 1;\npub fn reset() {}\n',
          'api.rs': 'use crate::package::loader::Plan;\nfn f() { let _ = crate::package::loader::run(); }\n',
          'package/loader.rs': 'pub struct Plan;\npub fn run() {}\nuse crate::state::{Rec, REC_MAX};\n',
          'package/resident.rs': 'use crate::state::Rec;\nuse crate::state::reset;\n',
        }),
      ),
    ).toEqual(
      sorted([
        ['boundary-abi', 'api.rs'],
        ['boundary-hook', 'api.rs'],
        ['boundary-abi', 'package/loader.rs'],
        ['boundary-table', 'package/loader.rs'],
        ['boundary-abi', 'package/resident.rs'],
      ]),
    );
  });

  it('does not read host tests and inline test modules', () => {
    expect(
      found({
        'dlog.rs': '',
        'tick.rs': '#[cfg(test)]\nmod tests {\n    use crate::package::x::y;\n}\n',
        'store_tests.rs': 'use crate::package::files;\n',
        'package/files_tests.rs': 'use crate::dlog;\n',
      }),
    ).toEqual([]);
  });

  it('resolves super chains against the module path', () => {
    expect(
      sorted(
        found({
          'dlog.rs': '',
          'package/mod.rs': '',
          'package/loader/mod.rs': '',
          'package/loader/plan.rs': 'use super::super::super::dlog;\nfn f() { super::super::super::dlog::w(); }\n',
          'package/loader/ok.rs':
            'use super::plan;\nuse super::super::loader::plan as p;\nfn f() { super::plan::run(); }\n',
          'tick.rs': 'fn f() { self::x(); }\n',
          'ui/mod.rs': 'use super::package::files;\n',
          'package/files.rs': '',
        }),
      ),
    ).toEqual(
      sorted([
        ['boundary-hook', 'ui/mod.rs'],
        ['boundary-table', 'package/loader/plan.rs'],
        ['boundary-table', 'package/loader/plan.rs'],
      ]),
    );
  });

  it('flags inline crate paths inside package', () => {
    expect(
      found({
        'dlog.rs': '',
        'package/files.rs': 'fn f() { crate::dlog::write(); crate::package::scan::run(); }\n',
        'package/resident.rs': 'fn f() { crate::dlog::write(); }\n',
      }),
    ).toEqual([['boundary-table', 'package/files.rs']]);
  });

  it('flags each crossing of a use tree mixing both sides', () => {
    expect(
      sorted(
        found({
          'dlog.rs': '',
          'tick.rs': 'use crate::{dlog, package::files};\n',
          'package/files.rs': 'use crate::{dlog, package::scan};\nuse dkrt_abi::X;\n',
        }),
      ),
    ).toEqual(
      sorted([
        ['boundary-hook', 'tick.rs'],
        ['boundary-table', 'package/files.rs'],
      ]),
    );
  });

  it('takes type and item from declarations, not the case', () => {
    expect(
      sorted(
        found({
          'state.rs':
            'pub struct Rec;\nimpl Rec { pub fn new() {} }\npub enum Kind { A }\npub const MAX: u8 = 1;\npub fn Odd() {}\npub type Alias = u8;\n',
          'package/a.rs': 'fn f() { crate::state::Rec::new(); }\n',
          'package/b.rs': 'fn f() { let _ = crate::state::Kind::A; }\n',
          'package/c.rs': 'fn f() { crate::state::Odd(); let _ = crate::state::MAX; }\n',
          'package/d.rs': 'use crate::state::Alias;\n',
        }),
      ),
    ).toEqual(
      sorted([
        ['boundary-abi', 'package/a.rs'],
        ['boundary-abi', 'package/b.rs'],
        ['boundary-abi', 'package/d.rs'],
        ['boundary-table', 'package/c.rs'],
        ['boundary-table', 'package/c.rs'],
      ]),
    );
  });

  it('exempts functions only and reads lib.rs', () => {
    expect(
      sorted(
        found({
          'lib.rs': 'mod package;\npub use package::loader::Plan;\nfn init() { package::boot::run(); }\n',
          'hooks.rs':
            'use crate::package::boot;\nfn f() { crate::package::boot::run(); let _: crate::package::loader::Plan; }\n',
          'state.rs': 'pub struct Rec;\npub fn reset() {}\n',
          'package/loader.rs': 'pub struct Plan;\n',
          'package/resident.rs': 'use crate::state::reset;\nfn f(_: crate::state::Rec) {}\n',
        }),
      ),
    ).toEqual(
      sorted([
        ['boundary-abi', 'hooks.rs'],
        ['boundary-abi', 'lib.rs'],
        ['boundary-abi', 'package/resident.rs'],
        ['boundary-hook', 'lib.rs'],
      ]),
    );
  });

  it('does not read items behind cfg(test) on one line or several', () => {
    expect(
      found({
        'dlog.rs': '',
        'package/a.rs':
          '#[cfg(test)] mod t { use crate::dlog; }\n#[cfg(test)]\nuse crate::dlog;\n' +
          '#[cfg(test)]\npub(crate) use crate::dlog as d;\n' +
          '#[cfg(test)]\n#[allow(dead_code)]\nfn f() {\n    crate::dlog::w();\n}\n' +
          '#[cfg(all(test, unix))] fn g() { crate::dlog::w(); }\n',
        'package/b.rs': '#[cfg(not(test))]\nfn f() { crate::dlog::w(); }\n',
      }),
    ).toEqual([['boundary-table', 'package/b.rs']]);
  });

  it('treats a method as no module item', () => {
    // `Box::reset` names a type's function (an abi crossing); `api::reset` is declared by nobody at the top level, so it is a plain table crossing
    expect(
      sorted(
        found({
          'lib.rs': 'mod package;\nmod api;\n',
          'api.rs': 'pub struct Box;\nimpl Box { pub fn reset() {} }\nmod inner { pub struct Plan; }\n',
          'package/a.rs': 'fn f() { crate::api::Box::reset(); }\nfn g() { crate::api::reset(); }\n',
        }),
      ),
    ).toEqual(
      sorted([
        ['boundary-abi', 'package/a.rs'],
        ['boundary-table', 'package/a.rs'],
      ]),
    );
  });

  it('knows the lib.rs alias of the package and path modules', () => {
    expect(
      found({
        'lib.rs': '#[path = "aux_task.rs"]\npub mod aux;\nuse package::loader;\nmod package;\n',
        'aux_task.rs': 'pub fn run() {}\n',
        'package/files.rs': 'fn f() { crate::aux::run(); }\n',
        'package/loader.rs': '',
      }),
    ).toEqual([['boundary-table', 'package/files.rs']]);
  });
});
