// PEEK in the pure TypeScript client (`DkSession.peek`, dkupload-core.ts) against a fake device whose RAM is a byte array: a read longer than one
// request is made of several, and a range the device file does not list is the device's E_PEEK.
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { PEEK_MAX, SERVICE_CMD } from '@digi/dk-session/gen_proto';
import { FakeDebug } from './fake-debug.ts';

const BASE = 0x40100000;
const RAM = Uint8Array.from({ length: 1500 }, (_, i) => (i * 7) & 255);

/** A device whose RAM is `RAM` at `BASE`; `reads` records the (address, length) of each request. */
const ramDevice = () => {
  const reads: [number, number][] = [];
  const dev = new FakeDebug(({ body }) => {
    const view = new DataView(Uint8Array.from(body).buffer);
    const [addr, len] = [view.getUint32(0), view.getUint16(4)];
    reads.push([addr, len]);
    const inside = addr >= BASE && addr + len <= BASE + RAM.length && len >= 1 && len <= PEEK_MAX;
    const head = [addr >>> 24, (addr >> 16) & 255, (addr >> 8) & 255, addr & 255, len >> 8, len & 255];
    return inside ? { body: [...head, ...RAM.subarray(addr - BASE, addr - BASE + len)] } : { status: -63 };
  });
  return { dev, reads };
};

test('a long read is several PEEK requests of at most PEEK_MAX bytes, joined', async () => {
  const { dev, reads } = ramDevice();
  const s = dev.session();
  const bytes = await s.peek(BASE + 4, 1300);
  assert.deepEqual([...bytes], [...RAM.subarray(4, 1304)]);
  assert.deepEqual(reads, [
    [BASE + 4, 512],
    [BASE + 516, 512],
    [BASE + 1028, 276],
  ]);
  assert.equal(SERVICE_CMD.PEEK, 0x21);
});

test('a range the device does not allow is the device error', async () => {
  const s = ramDevice().dev.session();
  await assert.rejects(s.peek(BASE - 4, 8), /E_PEEK|peek/i);
});
