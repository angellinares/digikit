import { expect, test, vi } from 'vitest';
import type { Device } from '@digi/test-support';

const facts = vi.hoisted(() => ({ ready: new Set<string>(), dsp: new Set<string>() }));
vi.mock('@digi/test-support', async (original) => ({
  ...(await original<typeof import('@digi/test-support')>()),
  hasReadyDir: (device: string) => facts.ready.has(device),
  hasDsp: (device: string) => facts.dsp.has(device),
}));

const { rigPlan } = await import('../runtime/devices.ts');
const plan = (device: string, dsp: 'zero' | 'sharc' | undefined) => rigPlan(device as Device, dsp);

test('a device with prebuilt images and a SHARC copies the listed image and keeps the requested DSP', () => {
  facts.ready.add('fixture-full');
  facts.dsp.add('fixture-full');
  expect(plan('fixture-full', 'sharc')).toEqual({ image: 'listed', dsp: 'sharc' });
  expect(plan('fixture-full', undefined)).toEqual({ image: 'listed', dsp: undefined });
});

test('a device without a SHARC cold-boots whatever DSP was requested', () => {
  facts.ready.add('fixture-nodsp');
  expect(plan('fixture-nodsp', 'sharc')).toEqual({ image: 'listed', dsp: 'cold' });
});

test('a device without an acceptance ready dir builds its image with the patch runner', () => {
  facts.dsp.add('fixture-noready');
  expect(plan('fixture-noready', 'zero')).toEqual({ image: 'patchExec', dsp: 'zero' });
});
