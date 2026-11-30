// A static root set on a device: the roots it has a port for, the write guard after the runtime where the device turns it on.
import { describe, expect, it } from 'vitest';
import { rootsOn } from '../image-jobs.mjs';

const manifests = new Map(
  [
    ['core/runtime', ['xa-1.0', 'xb-1.0']],
    ['core/dsp-only', ['xa-1.0']],
    ['core/ui', ['xa-1.0', 'xb-1.0']],
  ].map(([id, ports]) => [id, { manifest: { id, ports } }]),
);
const set = ['core/runtime', 'core/dsp-only', 'core/ui'];

describe('rootsOn', () => {
  it('keeps every root on a device that has ports for all of them', () => {
    expect(rootsOn(set, 'xa', manifests, false)).toEqual(set);
  });

  it('drops the roots a device has no port for and adds the guard after the runtime', () => {
    expect(rootsOn(set, 'xb', manifests, true)).toEqual(['core/runtime', 'core/card-guard', 'core/ui']);
  });
});
