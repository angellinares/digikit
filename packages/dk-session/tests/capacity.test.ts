// CAPACITY: the entries are keyed by the kind's name, HEAP (the firmware heap) among them; a kind the host does not know keeps a numbered key.
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { DkSession, decode8in7, encode8in7 } from '../src/index.ts';
import { CAPACITY_KINDS } from '../src/gen_proto.ts';

const concat = (...p: Uint8Array[]) => Uint8Array.from(Buffer.concat(p.map((x) => Buffer.from(x))));

/** The CAPACITY reply body: version 1, the count, then per entry kind (u8), limit, used and largest (u32, big-endian). */
function body(entries: [number, number, number, number][]): Uint8Array {
  const b = new Uint8Array(2 + 13 * entries.length);
  b[0] = 1;
  b[1] = entries.length;
  const v = new DataView(b.buffer);
  entries.forEach(([kind, limit, used, largest], i) => {
    const at = 2 + 13 * i;
    b[at] = kind;
    v.setUint32(at + 1, limit);
    v.setUint32(at + 5, used);
    v.setUint32(at + 9, largest);
  });
  return b;
}

class Device {
  private queue: Uint8Array[] = [];
  private reply: Uint8Array;
  constructor(reply: Uint8Array) {
    this.reply = reply;
  }
  send(msg: Uint8Array) {
    decode8in7(msg.subarray(7, msg.length - 1));
    this.queue.push(
      concat(
        Uint8Array.of(0xf0, 0x7d, 0x64, 0x6b, 1, msg[5]! | 0x40, msg[6]!),
        encode8in7(concat(Uint8Array.of(0), this.reply)),
        Uint8Array.of(0xf7),
      ),
    );
  }
  async recv(): Promise<Uint8Array | null> {
    return this.queue.shift() ?? null;
  }
}

const capacity = (entries: [number, number, number, number][]) =>
  new DkSession(new Device(body(entries)), { timeoutMs: 200, retries: 0 }).capacity();

test('a HEAP entry is read by its name with its limit, used and largest', async () => {
  const c = await capacity([
    [CAPACITY_KINDS.ARENA, 4096, 100, 4000],
    [CAPACITY_KINDS.HEAP, 0x2000000, 0x400000, 0x1800000],
  ]);
  assert.deepEqual(c.HEAP, { limit: 0x2000000, used: 0x400000, largest: 0x1800000 });
  assert.deepEqual(c.ARENA, { limit: 4096, used: 100, largest: 4000 });
});

test('a runtime with static memory reports HEAP with limit 0, and an unknown kind keeps a numbered key', async () => {
  const c = await capacity([
    [CAPACITY_KINDS.HEAP, 0, 0, 0],
    [200, 7, 1, 0],
  ]);
  assert.equal(c.HEAP?.limit, 0);
  assert.deepEqual(c.kind200, { limit: 7, used: 1, largest: 0 });
});
