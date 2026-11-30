// device-literals: allow
// The devices of a device test record without `devices` (tools/nx/device-tests.mjs defaultDevices): the intersection of the pack
// devices of every module it declares, so a half exists only where all its packs can exist.
import { describe, expect, it } from 'vitest';
import { defaultDevices, fileDevices } from '../device-tests.mjs';

const packs = {
  own: ['dt2', 'dn2', 'st'],
  both: ['dt2', 'dn2', 'st'],
  fixture: ['dt2', 'dn2'],
  source: ['dt2', 'dn2'],
};
const moduleDevices = (id) => packs[id];

describe('default devices of a record', () => {
  it('gives every device when all modules pack for it', () => {
    const rec = { files: ['a'], modules: ['both'] };
    expect(fileDevices('a', [rec], packs.own, undefined, 'own', moduleDevices)).toEqual(['dt2', 'dn2', 'st']);
    expect(defaultDevices(rec, packs.own, 'own', moduleDevices).dropped).toEqual([]);
  });

  it('drops a device that a fixture does not pack for, and names the fixture', () => {
    const rec = { files: ['a'], modules: ['both', 'fixture'] };
    expect(fileDevices('a', [rec], packs.own, undefined, 'own', moduleDevices)).toEqual(['dt2', 'dn2']);
    expect(defaultDevices(rec, packs.own, 'own', moduleDevices).dropped).toEqual([{ device: 'st', module: 'fixture' }]);
  });

  it('counts the source of an alias', () => {
    const rec = { files: ['a'], aliases: { copy: 'source' } };
    expect(fileDevices('a', [rec], packs.own, undefined, 'own', moduleDevices)).toEqual(['dt2', 'dn2']);
  });

  it('keeps explicit devices as written', () => {
    const rec = { files: ['a'], modules: ['fixture'], devices: ['st'] };
    expect(fileDevices('a', [rec], packs.own, undefined, 'own', moduleDevices)).toEqual(['st']);
  });

  it('keeps the ready-snapshot devices for a project without a module', () => {
    const rec = { files: ['a'], modules: ['both'] };
    expect(fileDevices('a', [rec], undefined, undefined, undefined, moduleDevices)).toEqual(['dt2', 'dn2']);
  });
});
