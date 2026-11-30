import assert from 'node:assert/strict';
import { test } from 'vitest';
import { DkSession, type Clock } from '@digi/dk-session';
import { SERVICE_CMD } from '@digi/dk-session/gen_proto';
import { ReplayDaemon } from '../src/replay-daemon.ts';

// a hand-written trace: one test that reads 2 bytes of guest memory
const hex = (b: number[]): string => b.map((x) => x.toString(16).padStart(2, '0')).join('');
const peekBody = hex([0, 0, 0x10, 0, 0, 2]);
const peekReply = hex([0, 0, 0x10, 0, 0, 2, 0xaa, 0xbb]);
const synthetic = (body = peekBody) => [
  { kind: 'mark', test: 'synthetic', a: 0, ms: 0 },
  { kind: 'req', a: 0, ms: 1, cmd: SERVICE_CMD.PEEK, status: 0, body, reply: peekReply },
];
const clock: Clock = { now: async () => 0, pause: async () => {} };

test('answers the recorded request through a real DkSession', async () => {
  const daemon = new ReplayDaemon(synthetic(), 'synthetic');
  const dk = new DkSession(daemon.transport, { clock });
  assert.deepEqual([...(await dk.peek(0x1000, 2))], [0xaa, 0xbb]);
  assert.equal(daemon.divergence, undefined);
});

test('a mutated trace fails and names the first unmatched request', async () => {
  const daemon = new ReplayDaemon(synthetic(hex([0, 0, 0x10, 0, 0, 3])), 'synthetic');
  const dk = new DkSession(daemon.transport, { clock });
  await assert.rejects(() => dk.peek(0x1000, 2));
  assert.match(
    String(daemon.divergence?.message),
    /replay of 'synthetic': first unmatched request 0x21: sent 000010000002/,
  );
});

test('a request the trace has no reply for is recorded even when the caller swallows the error', async () => {
  const daemon = new ReplayDaemon(synthetic(), 'synthetic');
  const dk = new DkSession(daemon.transport, { clock });
  await dk.peek(0x1000, 2);
  await dk.peek(0x1000, 2).catch(() => undefined);
  assert.match(String(daemon.divergence?.message), /no more replies/);
});

test('the fake client answers recorded memory words and counts inputs', async () => {
  const daemon = new ReplayDaemon(
    [
      { kind: 'mark', test: 't', a: 0, ms: 0 },
      { kind: 'read', a: 0, ms: 0, addr: 0x20, word: 7 },
    ],
    't',
  );
  assert.equal(await daemon.client.memPeek(0x20), 7);
  assert.equal(await daemon.client.memPeek(0x24), null);
  await daemon.client.inputTap();
  assert.equal(daemon.done, 1);
});

test('a test the trace does not know is an error', () => {
  assert.throws(() => new ReplayDaemon(synthetic(), 'other'), /no test named 'other'/);
});
