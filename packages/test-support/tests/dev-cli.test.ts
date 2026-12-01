import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'vitest';
import { parseDevArgs } from '../src/dev/args.ts';
import { main, type CliDeps } from '../src/dev/cli.ts';
import { modulePreset, resolveModuleId } from '../src/dev/presets.ts';
import { watchLoop, isSourceChange } from '../src/dev/watch.ts';
import type { ModuleManifest } from '../src/emulator/module-manifests.ts';
import { closureOf } from '../src/emulator/module-manifests.ts';
import type { DevIo } from '../src/dev/run.ts';
import { fakeEmu } from './dev-fakes.ts';

const m = (id: string, type: string, requires: string[] = []): ModuleManifest => ({
  id,
  dir: `/m/${id}`,
  type,
  requires,
  objects: [{ place: 'cf.expansion' }],
  category: id.startsWith('core/') ? 'core' : 'content',
});
const manifests = (...list: ModuleManifest[]) => new Map(list.map((x) => [x.id, x]));
const sets = { emulator: ['core/base'] };

test('the options of dk:dev: a target and its flags, or one preset', () => {
  const a = parseDevArgs([
    'test/ui-demo',
    '--device',
    'dn2,dt2',
    '--store',
    'test/sine*,synth:X:8',
    '--trace',
    '--keys',
    'tap:NO',
    '--json',
    '--boot',
  ]);
  assert.deepEqual(
    [a.target, a.devices, a.store, a.trace, a.json, a.boot, a.panel],
    ['test/ui-demo', ['dn2', 'dt2'], ['test/sine*', 'synth:X:8'], true, true, true, false],
  );
  assert.equal(parseDevArgs(['--module', 'pluck', '--device', 'dt2']).preset, 'module:pluck');
  assert.equal(parseDevArgs(['--menu']).panel, true);
  assert.equal(parseDevArgs(['--menu', '--no-panel']).panel, false);
  for (const bad of [
    [],
    ['a', 'b'],
    ['--menu', '--ui-demo'],
    ['--menu', 'x'],
    ['--menu', '--keys', 'tap:A'],
    ['x', '--no-panel'],
    ['x', '--stop', '--watch'],
    ['--menu', '--device', 'dn2,dt2'],
    ['x', '--device', ','],
  ])
    assert.throws(() => parseDevArgs(bad), Error, JSON.stringify(bad));
});

test('a module preview: an alias or the exact id, a runtime kind, its dependencies in the base set', () => {
  const lib = manifests(
    m('core/dep', 'framework'),
    m('core/base', 'framework', ['core/dep']),
    m('example/voice', 'machine', ['core/base']),
  );
  assert.equal(resolveModuleId('voice', lib), 'example/voice');
  assert.equal(resolveModuleId('example/voice', lib), 'example/voice');
  const both = manifests(...lib.values(), m('other/voice', 'machine'));
  assert.throws(() => resolveModuleId('voice', both), /ambiguous.*example\/voice.*other\/voice/);
  assert.equal(resolveModuleId('example/voice', both), 'example/voice');
  assert.throws(() => resolveModuleId('absent', lib), /unknown module/);
  assert.equal(resolveModuleId('gone/module', lib, true), 'gone/module');
  assert.throws(() => resolveModuleId('gone', lib, true), /unknown module/);
  for (const kind of ['machine', 'fx', 'service']) {
    const one = manifests(
      m('core/dep', 'framework'),
      m('core/base', 'framework', ['core/dep']),
      m('example/preview', kind, ['core/base']),
    );
    const { id, preset } = modulePreset('preview', 'dn2', sets, one);
    assert.equal(id, 'example/preview');
    assert.deepEqual(preset.request, { target: 'emulator', store: ['example/preview*'], trace: false });
  }
  for (const kind of ['framework', 'raw'])
    assert.throws(
      () => modulePreset('preview', 'dn2', sets, manifests(m('example/preview', kind))),
      /runtime machine, fx or service/,
    );
  const missing = manifests(
    m('core/base', 'framework'),
    m('core/missing', 'framework'),
    m('example/dependency', 'tool', ['core/missing']),
    m('example/preview', 'machine', ['example/dependency']),
  );
  assert.throws(
    () => modulePreset('preview', 'dn2', sets, missing),
    /dependencies absent.*core\/missing.*example\/dependency/,
  );
});

test("a machine preview opens its source row, with the device's stock rows; any other kind opens DIGIKIT MODULES", () => {
  const lib = (kind: string) => manifests(m('core/base', 'framework'), m('example/preview', kind, ['core/base']));
  const machine = JSON.parse(modulePreset('preview', 'dt2', sets, lib('machine')).preset.keys) as { tap?: unknown }[];
  assert.equal(machine.filter((s) => s.tap === 'DOWN').length, 7);
  assert.equal(
    JSON.parse(modulePreset('preview', 'dn2', sets, lib('machine')).preset.keys).filter(
      (s: { tap?: unknown }) => s.tap === 'DOWN',
    ).length,
    5,
  );
  assert.match(
    modulePreset('preview', 'dn2', sets, lib('fx')).preset.keys,
    /tap:DOWN\*3,tap:YES,wait:600,shot:module$/,
  );
});

// main() over fakes
function deps(): {
  d: CliDeps;
  out: string[];
  err: string[];
  ran: string[];
  quit: string[];
  dirs: string[];
  root: string;
} {
  const out: string[] = [];
  const err: string[] = [];
  const ran: string[] = [];
  const quit: string[] = [];
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'digi-cli-'));
  const lib = manifests(m('core/base', 'framework'), m('example/voice', 'machine', ['core/base']));
  const emu = fakeEmu({ dsp: 'sharc' });
  const io = {
    manifest: (id: string) => lib.get(id)!,
    patchSets: () => sets,
    closure: (roots: readonly string[]) => closureOf(roots, (id) => lib.get(id)!),
    patchkit: async (args: string[]) => {
      ran.push(args[0]!);
      if (args.includes('--status'))
        return { stdout: JSON.stringify({ '/m/core/base': 'unchanged', '/m/example/voice': 'unchanged' }) };
      if (args[0] === 'pack') fs.writeFileSync(args[args.indexOf('-o') + 1]!, 'x');
      return { stdout: '' };
    },
    runDirFor: (r: { device: string }) => path.join(root, `run-devreload-${r.device}-x`),
    workDir: (d: string) => (fs.mkdirSync(d, { recursive: true }), d),
    lock: async () => () => {},
    root,
    answers: async () => true,
    quit: async (dir: string) => void quit.push(path.basename(dir)),
    attach: async () => undefined,
    boot: async () => emu,
    buildCard: async () => '/card',
    now: () => 0,
    log: () => {},
  } as unknown as DevIo;
  const dirs: string[] = [];
  const controller = new AbortController();
  const d: CliDeps = {
    io,
    manifests: () => lib,
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    faceplate: async (dir) => void ran.push(`faceplate ${path.basename(dir)}`),
    watch: (list) => (dirs.push(...list), () => {}),
    signal: controller.signal,
  };
  return { d, out, err, ran, quit, dirs, root };
}

test('a call prints the report, as text or as JSON per device', async () => {
  const t = deps();
  const shots = path.join(os.tmpdir(), 'digi-cli-shots');
  assert.equal(await main(['example/voice', '--device', 'dn2', '--out', shots, '--keys', 'wait:5'], t.d), 0);
  assert.match(t.out[0]!, /^dn2: DSP sharc \(auto\); boot \(no kept daemon\)/);
  const j = deps();
  assert.equal(await main(['example/voice', '--json', '--keys', 'wait:5', '--out', shots], j.d), 0);
  const report = JSON.parse(j.out[0]!);
  assert.deepEqual([report.device, report.path, report.dsp, report.steps[0].step], ['dn2', 'boot', 'sharc', 'wait:5']);
});

test('--stop ends the kept daemons of the target and names those it stopped', async () => {
  const t = deps();
  fs.mkdirSync(path.join(t.root, 'run-devreload-dn2-example_voice+store-x-sharc-b1'));
  fs.mkdirSync(path.join(t.root, 'run-devreload-dn2-example_other-sharc-b1'));
  assert.equal(await main(['example/voice', '--stop'], t.d), 0);
  assert.deepEqual(t.quit, []);
  assert.deepEqual(t.out, ['dn2: no daemon for example/voice']);
  fs.mkdirSync(path.join(t.root, 'run-devreload-dn2-example_voice-sharc-b2'));
  t.out.length = 0;
  assert.equal(await main(['example/voice', '--stop'], t.d), 0);
  assert.deepEqual(t.quit, ['run-devreload-dn2-example_voice-sharc-b2']);
  assert.deepEqual(t.out, ['dn2: daemon stopped (run-devreload-dn2-example_voice-sharc-b2)']);
});

test('a preset opens the faceplate on the run directory of the report; an error gives exit 2 and a message', async () => {
  const t = deps();
  assert.equal(await main(['--module', 'voice', '--out', path.join(os.tmpdir(), 'digi-cli-shots')], t.d), 0);
  assert.ok(t.ran.includes('faceplate run-devreload-dn2-x'));
  const bad = deps();
  assert.equal(await main(['--menu', '--device', 'dt2'], bad.d), 2);
  assert.match(bad.err[0]!, /written for dn2/);
  assert.equal(await main(['x', '--device', 'zz'], bad.d), 2);
  assert.match(bad.err[1]!, /unknown device/);
  assert.equal(await main(['--help'], bad.d), 0);
});

test('--watch runs once, again after an edit, reports a failed round and ends with Ctrl-C', async () => {
  let edit = () => {};
  const rounds: string[] = [];
  const errors: unknown[] = [];
  const controller = new AbortController();
  let n = 0;
  const done = watchLoop({
    run: async () => {
      rounds.push(`round ${++n}`);
      if (n === 2) throw new Error('compiler error');
      if (n === 3) controller.abort();
    },
    onError: (e) => errors.push(e),
    watch: (on) => ((edit = on), () => rounds.push('stopped')),
    signal: controller.signal,
    pause: async () => {},
  });
  await Promise.resolve();
  await new Promise((r) => setImmediate(r));
  edit();
  await new Promise((r) => setImmediate(r));
  edit();
  await done;
  assert.deepEqual(rounds, ['round 1', 'round 2', 'round 3', 'stopped']);
  assert.equal((errors[0] as Error).message, 'compiler error');
});

test('an edit of a source file counts, a file the build writes does not', () => {
  assert.equal(isSourceChange('src/pluck.c'), true);
  assert.equal(isSourceChange('module.toml'), true);
  assert.equal(isSourceChange(null), true);
  for (const f of ['build/pluck.dko.json', 'target/debug/x', 'src/.pluck.c.swp', 'src/pluck.c~'])
    assert.equal(isSourceChange(f), false, f);
});
