import assert from 'node:assert/strict';
import { test } from 'vitest';
import { registry } from '@digi/devices/node';
import { dspModeOf } from '../src/emulator/dsp-mode.ts';
import { closureOf, type ModuleManifest } from '../src/emulator/module-manifests.ts';

// Logic over fake manifests; the last tests read the real manifests of the repository (source files, no build).
const fake = (id: string, over: Partial<ModuleManifest> = {}): ModuleManifest => ({
  id,
  dir: `/x/${id}`,
  requires: [],
  objects: [{ place: 'cf.expansion' }],
  ...over,
});
const library: Record<string, ModuleManifest> = Object.fromEntries(
  [
    fake('t/cf'),
    fake('t/dsp', { objects: [{ place: 'cf.expansion' }, { place: 'dsp.l2' }] }),
    fake('t/needs-dsp', { requires: ['t/dsp'] }),
    fake('t/machine', { type: 'machine' }),
    fake('core/adapter', { type: 'framework', objects: [{ place: 'dsp.l2' }] }),
    fake('core/base', { type: 'framework', requires: ['core/adapter'] }),
    fake('x/adapter', { type: 'framework', objects: [{ place: 'dsp.l2' }] }),
  ].map((m) => [m.id, m]),
);
const read = (id: string) => {
  const m = library[id];
  if (!m) throw new Error(`unknown module ${id}`);
  return m;
};
const set = (name: string, ...roots: string[]) => ({ name, roots });

test('ColdFire-only modules and synthetic BSS modules run without a DSP', () => {
  assert.equal(dspModeOf({ modules: ['t/cf'] }, read), 'zero');
  assert.equal(dspModeOf({ modules: ['t/cf'], store: ['synth:arena:1024*'] }, read), 'zero');
});

test('a machine, an fx, a DSP object (also a required one), a host file or an unknown module needs the peer', () => {
  assert.equal(dspModeOf({ modules: ['t/machine'] }, read), 'sharc');
  assert.equal(dspModeOf({ modules: ['t/cf'], store: ['t/dsp*'] }, read), 'sharc');
  assert.equal(dspModeOf({ modules: ['t/needs-dsp'] }, read), 'sharc');
  assert.equal(dspModeOf({ modules: ['t/cf'], store: ['file:anywhere=modules'] }, read), 'sharc');
  assert.equal(dspModeOf({ modules: ['unknown/missing'] }, read), 'sharc');
});

test('the framework adapters of a zero-safe patch set are allowed in its roots only', () => {
  assert.equal(dspModeOf({ patchSet: set('emulator', 'core/base') }, read), 'zero');
  assert.equal(dspModeOf({ patchSet: set('sample-tracks', 'core/base') }, read), 'sharc');
  // content on the card never inherits the permission, and a non-core module's adapter is no framework adapter
  assert.equal(dspModeOf({ patchSet: set('emulator', 'core/base'), modules: ['t/dsp'] }, read), 'sharc');
  assert.equal(dspModeOf({ patchSet: set('emulator', 'core/base'), store: ['core/adapter*'] }, read), 'sharc');
  assert.equal(dspModeOf({ patchSet: set('emulator', 'x/adapter') }, read), 'sharc');
});

test('closureOf lists each required module once', () => {
  assert.deepEqual(closureOf(['core/base', 'core/adapter'], read), ['core/base', 'core/adapter']);
});

test('the real manifests: the emulator set runs without a DSP on both devices; sample-tracks and a sample module need it', () => {
  for (const device of ['dn2', 'dt2']) {
    const sets = registry().get(device).patchSets;
    const patchSet = (name: string) => ({ name, roots: sets[name]! });
    assert.equal(dspModeOf({ patchSet: patchSet('emulator') }), 'zero', device);
    assert.equal(dspModeOf({ patchSet: patchSet('emulator'), modules: ['test/ui-demo'] }), 'zero', device);
    assert.equal(dspModeOf({ patchSet: patchSet('emulator'), store: ['test/sine*'] }), 'sharc', device);
    assert.equal(dspModeOf({ patchSet: patchSet('sample-tracks') }), 'sharc', device);
  }
  assert.equal(dspModeOf({ modules: ['core/sample-pool'] }), 'sharc');
});
