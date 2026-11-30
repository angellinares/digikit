// A static root set on a device: the roots it has a port for, the write guard after the runtime where the device turns it on.
import { describe, expect, it } from 'vitest';
import { rootsOn } from '../image-jobs.mjs';

const manifests = new Map(
  [
    ['core/runtime', ['dt2-1.17', 'st-1.42']],
    ['core/rows', undefined],
    ['core/dyndsp', ['dt2-1.17']],
    ['core/ui', ['dt2-1.17', 'st-1.42']],
  ].map(([id, ports]) => [id, { manifest: { id, ports } }]),
);
const set = ['core/runtime', 'core/rows', 'core/dyndsp', 'core/ui'];

describe('rootsOn', () => {
  it('keeps every root on a device that has ports for all of them (a module with no ports is for dt2 and dn2)', () => {
    expect(rootsOn(set, 'dt2', manifests, false)).toEqual(set);
  });

  it('drops the roots a DSP-less device has no port for and adds the guard after the runtime', () => {
    expect(rootsOn(set, 'st', manifests, true)).toEqual(['core/runtime', 'core/card-guard', 'core/ui']);
  });
});
