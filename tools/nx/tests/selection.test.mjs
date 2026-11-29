// Selector rules of the merge gate over fixture file lists (docs/TESTING.md "Runtime areas", "Nx gate"): the platform area map, the users of
// a changed port declaration and the rule for a hand-edited device file.
import { describe, expect, it } from 'vitest';
import { deviceShorts } from '../device-files.mjs';
import { ownershipSelection } from '../device-owners.mjs';
import { gateContext, selectableChanges } from '../gate-context.mjs';
import { objectGated } from '../object-feeds.mjs';
import { changedObjects, objectChangeMessage } from '../object-state.mjs';
import { declaredUsers, portEntryUsers } from '../port-entries.mjs';
import { areaSelection, checkComplete, classify, loadAreas, portAreaSelection } from '../runtime-areas.mjs';
import { applyConfinement, confinedToSelection, isDocumentationFile } from '../selection-files.mjs';
import { changedFiles, FAN_OUT_LIMIT, smokeSelected } from '../test-subset.mjs';

const areas = loadAreas();
const [DEV] = deviceShorts();

describe('platform areas', () => {
  it('fails a file of a platform module that has no area', () => {
    const bare = { ...areas, areas: { ...areas.areas } };
    delete bare.areas['platform-lfo-table'];
    expect(
      checkComplete(['runtime/platform/lfo-table/src/cf/table.c', 'runtime/platform/input/module.toml'], bare),
    ).toEqual(['runtime/platform/lfo-table/src/cf/table.c']);
  });

  it('keeps the host crate of ui and unit-test sources host-proven', () => {
    expect(classify('runtime/platform/ui/host/src/lib.rs', areas)).toEqual({ kind: 'host-proven' });
    expect(classify('runtime/platform/new-module/tests/x.c', areas)).toEqual({ kind: 'host-proven' });
  });

  it('leaves a path outside the runtime scope to ownership', () => {
    expect(classify('services/shortcuts/dks/src/lib.rs', areas)).toBeUndefined();
  });
});

const GENERATED = (hook, extra = '') => `
[port]
device = "${DEV}"
version = "1.17"
${extra}
[[anchor]]
name = "cf.draw.fn.rect"
addr = 1
[[hook]]
name = "cf.input.hook.key_event"
mode = "${hook}"
`;
const DECLARED = declaredUsers([
  `[[fn]]\nname = "cf.draw.fn.rect"\nusers = ["core/ui"]\n[[hook]]\nname = "cf.input.hook.key_event"\nusers = ["core/input"]\n`,
]);

describe('users of a changed generated port file', () => {
  it('selects the users of the entries that differ', () => {
    const got = portEntryUsers({ head: GENERATED('before'), base: GENERATED('replace'), declared: DECLARED });
    expect(got).toEqual({ users: ['core/input'], wide: false });
  });

  it('sees a change nested inside an entry', () => {
    const nested = (v) =>
      `[port]\ndevice = "${DEV}"\n[[hook]]\nname = "cf.input.hook.key_event"\n[hook.args]\nreg = { a = 1, b = ${v} }\n`;
    const got = portEntryUsers({ head: nested(2), base: nested(1), declared: DECLARED });
    expect(got).toEqual({ users: ['core/input'], wide: false });
  });

  it('is wide when the header or a limit changes', () => {
    const got = portEntryUsers({
      head: GENERATED('before', 'sha = "b"'),
      base: GENERATED('before', 'sha = "a"'),
      declared: DECLARED,
    });
    expect(got.wide).toBe(true);
  });

  it('is wide for an entry no declaration names', () => {
    const got = portEntryUsers({
      head: GENERATED('before'),
      base: GENERATED('before').replace('cf.draw.fn.rect', 'cf.x'),
      declared: DECLARED,
    });
    expect(got.wide).toBe(true);
  });
});

const project = (name, root, files) => ({
  name,
  root,
  subjects: [],
  targets: files.map((f) => `test-device--${f}--${DEV}`),
  metadata: { runtimeAcceptance: [{ files: files.map((f) => `${f}.device.test.ts`) }] },
});
const projects = [
  project('core/input', 'runtime/platform/input', ['input-adapter']),
  project('core/ui', 'runtime/platform/ui', ['ui']),
];
const select = (changed, hooks) =>
  ownershipSelection(projects, {
    changed,
    portEntries: (f) => (f.startsWith(`ports/${DEV}-`) ? hooks : undefined),
    deviceOf: (f) => (f === `devices/${DEV}.toml` || f.startsWith(`ports/${DEV}-`) ? DEV : undefined),
  });

describe('port bindings and device files', () => {
  it('selects the tests of the users of a changed generated entry, no device', () => {
    const got = select([`ports/${DEV}-1.0.toml`], { users: ['core/input'], wide: false });
    expect(got.tests.map((t) => t.project)).toEqual(['core/input']);
    expect(got.devices).toEqual([]);
  });

  it('keeps every half of the device for a wide change of a port file', () => {
    const got = select([`ports/${DEV}-1.0.toml`], { users: [], wide: true });
    expect(got.tests).toEqual([]);
    expect(got.devices).toEqual([DEV]);
  });

  it('keeps every half of the device for a hand-edited device file', () => {
    const got = select([`devices/${DEV}.toml`], undefined);
    expect(got.devices).toEqual([DEV]);
  });
});

describe('declaring area of a changed port binding', () => {
  const inputArea = {
    scope: ['runtime/platform/**'],
    areas: { 'platform-input': { globs: ['runtime/platform/input/**'], tests: ['core/ui:ui.device.test.ts'] } },
  };
  it('selects the area tests of a platform user of the changed declaration', () => {
    const got = portAreaSelection(projects, [{ file: 'ports/fw/input.toml', project: 'core/input' }], inputArea);
    expect(got.tests.map((t) => [t.project, t.changed])).toEqual([['core/ui', ['ports/fw/input.toml']]]);
  });

  it('ignores a user outside the platform modules and a file that is no port file', () => {
    const got = portAreaSelection(
      [...projects, { name: 'svc', root: 'services/svc', targets: [] }],
      [
        { file: 'ports/fw/input.toml', project: 'svc' },
        { file: 'runtime/platform/input/module.toml', project: 'core/input' },
      ],
      inputArea,
    );
    expect(got.tests).toEqual([]);
  });
});

describe('gate context against the base', () => {
  const decl = (users) =>
    `[[hook]]\nname = "cf.input.hook.key_event"\nusers = [${users.map((u) => `"${u}"`).join(', ')}]\n`;
  const ctx = ({ now = {}, before = {}, ...rest }) =>
    gateContext('/x', 'base' in rest ? rest.base : 'main', {
      read: (f) => now[f],
      show: (f) => before[f],
      declarationTexts: () => [decl(['core/input'])],
      deviceGlobs: () => [{ short: DEV, globs: [`ports/${DEV}-*.toml`] }],
    });
  const F = 'ports/fw/input.toml';

  it('names the users of a declaration added since the base', () => {
    expect(ctx({ now: { [F]: decl(['core/input']) } }).portUsers(F)).toEqual(['core/input']);
  });

  it('names the users of a changed declaration, old and new, not those of an unchanged one', () => {
    const two = `${decl(['core/input'])}[[hook]]\nname = "b"\nusers = ["core/ui"]\n`;
    const three = `${decl(['core/input'])}[[hook]]\nname = "b"\nusers = ["core/ui", "core/x"]\n`;
    expect(
      ctx({ now: { [F]: three }, before: { [F]: two } })
        .portUsers(F)
        .sort(),
    ).toEqual(['core/ui', 'core/x']);
  });

  it('names the users of a declaration removed since the base: the file is gone, so none', () => {
    expect(ctx({ before: { [F]: decl(['core/input']) } }).portUsers(F)).toEqual([]);
  });

  it('counts every declaration as changed when no base is given', () => {
    const none = ctx({ now: { [F]: decl(['core/a']) }, before: { [F]: decl(['core/b']) }, base: undefined });
    expect(none.portUsers(F)).toEqual(['core/a']);
  });

  it('reads a generated port file against the base text', () => {
    const file = `ports/${DEV}-1.0.toml`;
    const port = (mode) => GENERATED(mode);
    const changed = ctx({ now: { [file]: port('before') }, before: { [file]: port('replace') } }).portEntries(file);
    expect(changed).toEqual({ users: ['core/input'], wide: false });
  });

  it('is wide for a generated port file without a base, a new one or a removed one', () => {
    const file = `ports/${DEV}-1.0.toml`;
    expect(ctx({ now: { [file]: GENERATED('before') }, base: undefined }).portEntries(file).wide).toBe(true);
    expect(ctx({ before: { [file]: GENERATED('before') } }).portEntries(file).wide).toBe(true);
    expect(ctx({ now: { [file]: GENERATED('before') } }).portEntries(file).wide).toBe(true);
  });

  it('leaves a file that is no generated port file alone', () => {
    expect(ctx({}).portEntries('ports/fw/input.toml')).toBeUndefined();
  });
});

describe('gate selection files', () => {
  const lfoArea = {
    scope: ['runtime/platform/**'],
    areas: { 'platform-lfo': { globs: ['runtime/platform/lfo/**'], tests: ['core/ui:ui.device.test.ts'] } },
  };
  const halves = [`core/ui:test-device--ui--${DEV}`];

  const auto = {
    tests: [{ project: 'core/ui', file: 'ui.device.test.ts' }],
    deviceFiles: ['devices/x.toml'],
    changed: [],
  };
  const namedTest = { project: 'core/lfo', file: 'lfo.device.test.ts' };
  const tests = (sel) => sel.tests.map((t) => t.project);

  it('plans no automatic test, device file or smoke for a diff confined to the selection files', () => {
    const changed = ['tools/nx/runtime-areas.json', 'tools/nx/test-subset.mjs', 'tools/nx/tests/selection.test.mjs'];
    const sel = applyConfinement(auto, [], changed);
    expect(sel.tests).toEqual([]);
    expect(sel.deviceFiles).toEqual([]);
    expect(smokeSelected(changed, new Set(halves))).toBe(false);
  });

  it('plans no test and no smoke for a documentation-only diff', () => {
    const changed = ['docs/TESTING.md', 'docs/findings/1-x.md'];
    expect(changed.every(isDocumentationFile)).toBe(true);
    const sel = applyConfinement(auto, [], changed);
    expect(sel.tests).toEqual([]);
    expect(sel.deviceFiles).toEqual([]);
    expect(smokeSelected(changed, new Set(halves))).toBe(false);
  });

  it('selects normally when documentation changes with a platform file', () => {
    const changed = ['docs/TESTING.md', 'runtime/platform/lfo/src/cf/lfo.c'];
    expect(confinedToSelection(changed)).toBe(false);
    expect(tests(applyConfinement(auto, [], changed))).toEqual(['core/ui']);
    expect(smokeSelected(changed, new Set(halves))).toBe(true);
  });

  it('keeps the tests the user named when the diff is confined', () => {
    expect(tests(applyConfinement(auto, [namedTest], ['tools/nx/test-subset.mjs']))).toEqual(['core/lfo']);
  });

  it.each([
    ['a platform file', 'runtime/platform/lfo/src/cf/lfo.c'],
    ['a device file', 'devices/x.toml'],
    ['a test file', 'modules/fx/a/b/tests/b.device.test.ts'],
    ['the device test key policy', 'tools/nx/device-test-keys.mjs'],
  ])('selects normally when a selection file changes with %s', (_name, other) => {
    const changed = ['tools/nx/device-owners.mjs', other];
    expect(confinedToSelection(changed)).toBe(false);
    const sel = applyConfinement(auto, [namedTest, auto.tests[0]], changed);
    expect(tests(sel)).toEqual(['core/ui', 'core/lfo']);
    expect(sel.deviceFiles).toEqual(['devices/x.toml']);
    expect(smokeSelected(changed, new Set(halves))).toBe(true);
  });

  it('still selects the area and the smoke set when a platform file changes with a selection file', () => {
    const changed = ['tools/nx/device-owners.mjs', 'runtime/platform/lfo/src/cf/lfo.c'];
    expect(confinedToSelection(changed)).toBe(false);
    expect(areaSelection(projects, changed, lfoArea).tests.map((t) => t.project)).toEqual(['core/ui']);
    expect(smokeSelected(changed, new Set(halves))).toBe(true);
  });

  it('keeps the smoke set off when no device half is affected', () => {
    expect(smokeSelected(['runtime/platform/lfo/src/cf/lfo.c'], new Set())).toBe(false);
  });
});

describe('changedFiles', () => {
  const git = (_root, ...args) =>
    args[0] === 'diff'
      ? ['tools/a.mjs']
      : ['runtime/platform/dsp-link/host/target/x', 'runtime/platform/dsp-link/host/AGENTS.md'];
  it('leaves untracked files out of the gate selection and counts them', () => {
    expect(changedFiles('.', 'main', { untracked: false, git })).toEqual({
      files: ['tools/a.mjs'],
      ignoredUntracked: 2,
    });
  });
  it('keeps a tracked edit and, by hand, the untracked files', () => {
    expect(changedFiles('.', 'main', { git }).files).toHaveLength(3);
  });
  it('diffs against a head commit and ignores the working tree and untracked files', () => {
    const calls = [];
    const record = (_root, ...args) => {
      calls.push(args);
      return args[0] === 'merge-base' ? ['mergebase'] : ['tools/a.mjs'];
    };
    expect(changedFiles('.', 'x', { head: 'y', git: record })).toEqual({ files: ['tools/a.mjs'], ignoredUntracked: 0 });
    expect(calls).toEqual([
      ['merge-base', 'x', 'y'],
      ['diff', '--name-only', 'mergebase', 'y'],
    ]);
  });
});

describe('provenance-only built objects', () => {
  const O = 'runtime/core/build/package.dko.json';
  const object = (extra) =>
    JSON.stringify({ source_sha256: 'a', toolchain: { cflags: ['-O1'], name: 'cc' }, sections: [1, 2], ...extra });
  const ctx = (now, before) =>
    gateContext('/x', 'main', {
      read: (f) => ({ [O]: now })[f],
      show: (f) => ({ [O]: before })[f],
      deviceGlobs: () => [],
    });
  const selectable = (c, files) => selectableChanges(files, c).files;

  it('selects nothing when only source_sha256 and toolchain.cflags differ', () => {
    const c = ctx(object({ source_sha256: 'b', toolchain: { cflags: ['-O2'], name: 'cc' } }), object());
    expect(c.provenanceOnly(O)).toBe(true);
    expect(selectableChanges([O], c)).toEqual({ files: [], provenanceOnly: [O] });
  });

  it('selects a file deleted in head', () => {
    expect(selectable(ctx(undefined, object()), [O])).toEqual([O]);
  });

  it('selects a field-order change', () => {
    const swapped = JSON.stringify({
      sections: [1, 2],
      toolchain: { cflags: ['-O1'], name: 'cc' },
      source_sha256: 'a',
    });
    expect(selectable(ctx(swapped, object()), [O])).toEqual([O]);
  });

  it('selects an array element order change', () => {
    expect(selectable(ctx(object({ sections: [2, 1] }), object()), [O])).toEqual([O]);
  });

  it('selects a file that is not an object', () => {
    expect(selectable(ctx('not json', object()), [O])).toEqual([O]);
  });

  it('selects normally when a section or the ABI differs', () => {
    expect(ctx(object({ sections: [1, 3] }), object()).provenanceOnly(O)).toBe(false);
    expect(ctx(object({ abi: 2 }), object()).provenanceOnly(O)).toBe(false);
  });

  it('keeps the area of a real source file next to a provenance-only object', () => {
    const c = ctx(object({ source_sha256: 'b' }), object());
    const src = 'runtime/core/src/rs/src/admin_cmds.rs';
    expect(selectable(c, [O, src])).toEqual([src]);
  });

  it('does not treat a new object or another file as provenance-only', () => {
    expect(ctx(object(), undefined).provenanceOnly(O)).toBe(false);
    expect(ctx(object(), object()).provenanceOnly('runtime/core/src/x.rs')).toBe(false);
  });
});

describe('object-gated selection', () => {
  const SRC = 'runtime/core/src/rs/src/a.rs';
  const OBJ = 'runtime/core/build/runtime.dko.json';
  const feedsOnly = { [SRC]: { objects: [OBJ], artifact: false } };
  const gate = (files, feeds, differs) => objectGated(files, (f) => feeds[f], new Set(differs));

  it('selects none for a source that feeds only objects that did not change', () => {
    expect(gate([SRC], feedsOnly, [])).toEqual({ unchanged: [{ file: SRC, objects: [OBJ] }], kept: [] });
  });

  it('keeps a source whose object changed beyond provenance', () => {
    expect(gate([SRC], feedsOnly, [OBJ])).toEqual({ unchanged: [], kept: [SRC] });
  });

  it('treats a provenance-only object diff as unchanged (the object is not in the differing set)', () => {
    const O = OBJ;
    const c = gateContext('/x', 'main', {
      read: () => JSON.stringify({ source_sha256: 'b', sections: [1] }),
      show: () => JSON.stringify({ source_sha256: 'a', sections: [1] }),
      declarationTexts: () => [],
      deviceGlobs: () => [],
    });
    const { files } = selectableChanges([O], c);
    expect(gate([SRC], feedsOnly, files)).toEqual({ unchanged: [{ file: SRC, objects: [O] }], kept: [] });
  });

  it("keeps today's rule for a source that also feeds a pack, a daemon or a CLI", () => {
    const feeds = { [SRC]: { objects: [OBJ], artifact: true } };
    expect(gate([SRC], feeds, [])).toEqual({ unchanged: [], kept: [SRC] });
  });

  it('keeps a file the graph does not know or that feeds no object', () => {
    expect(gate(['x/unknown.rs'], {}, [])).toEqual({ unchanged: [], kept: ['x/unknown.rs'] });
    expect(gate([SRC], { [SRC]: { objects: [], artifact: false } }, [])).toEqual({ unchanged: [], kept: [SRC] });
  });
});

describe('committed objects during a gate run', () => {
  const state = (o) => new Map(Object.entries(o));

  it('reports a rewritten, a new and a removed object', () => {
    const before = state({ 'a/build/x.dko.json': '1', 'b/build/y.dko.json': '2', 'c/build/z.dko.json': '3' });
    const after = state({ 'a/build/x.dko.json': '1', 'b/build/y.dko.json': '9', 'd/build/w.dko.json': '4' });
    expect(changedObjects(before, after)).toEqual(['b/build/y.dko.json', 'c/build/z.dko.json', 'd/build/w.dko.json']);
  });

  it('is silent when nothing moved and names the files and the fix when something did', () => {
    expect(changedObjects(state({ a: '1' }), state({ a: '1' }))).toEqual([]);
    expect(objectChangeMessage([])).toBe('');
    const message = objectChangeMessage(['runtime/core/build/runtime.dko.json']);
    expect(message).toContain('runtime/core/build/runtime.dko.json');
    expect(message).toContain('rebuild and commit');
  });
});

describe('hub files (imported by more than FAN_OUT_LIMIT device test files)', () => {
  const many = (n) => Array.from({ length: n }, (_, i) => `t${i}`);
  const hubProjects = [
    { ...project('suite', 'tests/suite', many(FAN_OUT_LIMIT + 1)), subjects: [] },
    { ...project('named', 'tests/named', ['named']), subjects: ['pkg/driver'] },
    { name: 'pkg/driver', root: 'packages/driver', subjects: [], targets: [], metadata: {} },
  ];
  // Every test of `suite` imports packages/driver/src/a.ts; only `named` and the first suite test import b.ts.
  const closureOf = (root, file) => [
    'packages/driver/src/a.ts',
    ...(root === 'tests/named' || file === 't0.device.test.ts' ? ['packages/driver/src/b.ts'] : []),
  ];
  const sel = (changed) => ownershipSelection(hubProjects, { changed, closureOf });

  it('selects the tests naming the owner, not the importers, and reports the hub', () => {
    const got = sel(['packages/driver/src/a.ts']);
    expect(got.tests.map((t) => t.project)).toEqual(['named']);
    expect(got.hubs.map((h) => [h.file, h.count, h.project])).toEqual([
      ['packages/driver/src/a.ts', FAN_OUT_LIMIT + 2, 'pkg/driver'],
    ]);
    expect(got.hubNotes[0]).toMatch(
      /a\.ts: imported by 27 device test files \(limit 25\), a hub: selects the smoke set/,
    );
  });

  it('keeps the importers of a file below the limit', () => {
    const got = sel(['packages/driver/src/b.ts']);
    expect([...new Set(got.tests.map((t) => t.project))].sort()).toEqual(['named', 'suite']);
    expect(got.hubs).toEqual([]);
  });

  it('treats a file imported by exactly the limit as no hub', () => {
    const edge = [
      { ...project('suite', 'tests/suite', many(FAN_OUT_LIMIT)), subjects: [] },
      { name: 'pkg/driver', root: 'packages/driver', subjects: [], targets: [], metadata: {} },
    ];
    const got = ownershipSelection(edge, {
      changed: ['packages/driver/src/a.ts'],
      closureOf: () => ['packages/driver/src/a.ts'],
    });
    expect(got.hubs).toEqual([]);
    expect(got.tests).toHaveLength(FAN_OUT_LIMIT);
  });

  it('makes a test-support or dk-session file a hub', () => {
    const support = [
      ...hubProjects,
      { name: 'test-support', root: 'packages/test-support', subjects: [], targets: [], metadata: {} },
    ];
    for (const file of ['packages/test-support/src/session.ts', 'packages/dk-session/src/waits.ts']) {
      const got = ownershipSelection(support, { changed: [file], closureOf: () => [file] });
      expect(got.hubs.map((h) => h.file)).toEqual([file]);
    }
  });
});
