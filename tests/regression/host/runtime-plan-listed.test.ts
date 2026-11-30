import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { devicesOf } from '../runtime/devices.ts';
import { prepareRuntimePlanListedOffline } from '../runtime/runtime-plan.ts';

const sha = (bytes: string) => createHash('sha256').update(bytes).digest('hex');
const fake = vi.hoisted(() => ({ dir: '' }));
vi.mock('../../../packages/test-support/src/firmware-inputs.ts', async (original) => ({
  ...(await original<object>()),
  repoRoot: () => fake.dir,
  resolveInputs: () => ({ syx: path.join(fake.dir, 'stock.syx') }),
}));

const roots = ['core/runtime', 'core/rows'];
const [dev] = devicesOf(() => true);
const options = { device: dev, firmware: '1.0' } as never;

beforeAll(() => {
  fake.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'listed-plan-'));
  const write = (rel: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(fake.dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(fake.dir, rel), text);
  };
  write('tests/regression/runtime/image-roots.json', JSON.stringify({ sets: [{ id: 'both', roots }] }));
  write('stock.syx', 'stock');
  write(`dist/bytes/images/${dev}/both.syx`, 'image');
  write(
    `dist/bytes/images/${dev}/both.plan.json`,
    JSON.stringify({
      base: { device: dev, version: '1.0', syx_sha256: sha('stock') },
      modules: ['core/runtime@1'],
      symbols: {},
      output: { syx_sha256: sha('image') },
    }),
  );
  write(`dist/bytes/images/${dev}/both.addrmap.json`, '{}');
});
afterAll(() => fs.rmSync(fake.dir, { recursive: true, force: true }));

const prepare = () =>
  prepareRuntimePlanListedOffline(options, path.join(fake.dir, 'run'), fake.dir, [], { modules: roots });

test('a listed image is checked against the roots the device got, not the requested list', async () => {
  fs.writeFileSync(path.join(fake.dir, `dist/bytes/images/${dev}/both.roots.json`), JSON.stringify(['core/runtime']));
  await expect(prepare()).resolves.toMatchObject({ preparedImage: { modules: ['core/runtime'] } });
});

test('a root the device got but the plan lacks fails the identity check', async () => {
  fs.writeFileSync(path.join(fake.dir, `dist/bytes/images/${dev}/both.roots.json`), JSON.stringify(roots));
  await expect(prepare()).rejects.toThrow(/does not match the requested device, firmware and module roots/);
});
