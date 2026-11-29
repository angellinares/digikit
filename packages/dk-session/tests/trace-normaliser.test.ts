import assert from 'node:assert/strict';
import { test } from 'vitest';
import { CMD, SERVICE_CMD } from '../src/gen_proto.ts';
import { compareTraces, formatDivergence, normaliseTrace, type TraceRecord } from '../src/trace-normaliser.ts';

// synthetic records: the shape of trace-recorder.ts output, never a recorded trace
const rec = (kind: string, fields: Record<string, unknown> = {}, a = 0, ms = 0): TraceRecord => ({
  kind,
  a,
  ms,
  ...fields,
});
const ev = (seq: number, t: number): TraceRecord => rec('event', { ev: 'PAGE', k: 3, seq, t, flags: 0, args: [1, 2] });
const poll = (reply: string, ms: number): TraceRecord =>
  rec('req', { cmd: CMD.RELOAD_STATE, status: 0, body: '', reply }, 0, ms);
const run = (t: number, ms: number): TraceRecord[] => [
  rec('mark', { test: 'DN2 pages' }),
  rec('input', { op: 'tap', key: 'FUNC', holdMs: 40 }, 0, ms),
  ev(7, t),
  poll('00', ms),
];

test('firmware time, stamps and sequence numbers are not part of the normal form', () => {
  assert.equal(compareTraces(run(1000, 5), run(1900, 9)), null);
  const [n] = normaliseTrace(run(1000, 5));
  assert.deepEqual(n!.lines, [
    'input tap FUNC 40',
    'event PAGE 0 1,2',
    `req 0x${CMD.RELOAD_STATE.toString(16)} status 0 polled (was read)`,
  ]);
});

test('a polled reply is marked was read and its value is kept apart; poll counts collapse', () => {
  const [n] = normaliseTrace([rec('mark', { test: 't' }), poll('01', 1), poll('02', 2), poll('03', 3)]);
  assert.equal(n!.lines.length, 1);
  assert.deepEqual(
    n!.polled.map((p) => p.reply),
    ['01', '02', '03'],
  );
});

test('a memory read keeps only the requested bytes', () => {
  const peek = (reply: string): TraceRecord =>
    rec('req', { cmd: SERVICE_CMD.PEEK, status: 0, body: '000000100002', reply });
  const [a] = normaliseTrace([rec('mark', { test: 't' }), peek('000000100002aabb')]);
  const [b] = normaliseTrace([rec('mark', { test: 't' }), peek('000000100002aabbccdd')]);
  assert.deepEqual(a!.lines, b!.lines);
});

test('temp paths and wall times in strings are scrubbed', () => {
  const view = (path: string): TraceRecord => rec('view', { shot: path, at: '2026-11-30T01:02:03.456Z' });
  assert.equal(compareTraces([view('/var/folders/ab/cd/T/x1.png')], [view('/tmp/y2.png')]), null);
});

test('the first divergence is reported with its context', () => {
  const a = [
    rec('mark', { test: 't' }),
    ev(1, 0),
    rec('event', { ev: 'OTHER', k: 4, seq: 2, t: 0, flags: 0, args: [] }),
    rec('input', { op: 'turn', key: 'A', detents: 1 }),
  ];
  const b = [
    rec('mark', { test: 't' }),
    ev(1, 0),
    rec('event', { ev: 'OTHER', k: 4, seq: 2, t: 0, flags: 0, args: [] }),
    rec('input', { op: 'turn', key: 'A', detents: 2 }),
  ];
  a.push(rec('input', { op: 'tap', key: 'X' }));
  const d = compareTraces(a, b, { context: 1 });
  assert.ok(d);
  assert.equal(d.index, 2);
  assert.equal(d.a, 'input turn A 1');
  assert.equal(d.b, 'input turn A 2');
  assert.deepEqual(d.before, ['event OTHER 0 ']);
  assert.match(formatDivergence(d), /first divergence in 't' at line 2/);
});

test('a missing event or test is a divergence', () => {
  const a = [rec('mark', { test: 't' }), ev(1, 0)];
  assert.equal(compareTraces(a, [rec('mark', { test: 't' })])?.b, undefined);
  assert.equal(compareTraces(a, [])?.test, 't');
});
