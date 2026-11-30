// digikit/probe: the collector's logic on the host. The module's own C file is compiled with fake imports (`dk_dsp_link_*`, `dk_host_register`,
// `dk_log`) and fake reply records, and driven through the callback and the three commands. It checks which records add a word, the ring and
// its overruns, and the frame check of STATUS (frames, sequence errors for a dropped frame, checksum errors for a dropped or repeated word,
// the start inside a frame). No firmware, no emulator.
import { buildCHarness } from '@digi/test-support/c-harness';
import { expect, test } from 'vitest';

const MOD = 'modules/tool/digikit/probe';
const harness = () =>
  buildCHarness({
    sources: [`${MOD}/tests/collector-host.c`],
    includes: [`${MOD}/src/c`, 'sdk/include'],
    warnings: [],
    optimize: '-O1',
  });
const run = (lines: string[]) => harness().run({ input: lines, timeoutMs: 60_000 }).lines;

const bytesOf = (reply: string) => Buffer.from(reply.split(' ')[2] ?? '', 'hex');
const words = (raw: Buffer) => Array.from({ length: raw.length / 4 }, (_, i) => raw.readUInt32BE(4 * i));

const STATUS_KEYS = [
  'format', 'blocks', 'records', 'drops', 'repeats', 'idle', 'words', 'overruns',
  'cap', 'parsed', 'frames_ok', 'seq_errors', 'cks_errors', 'last_seq', 'last_beat', 'synced',
] as const;

function status(reply: string): Record<(typeof STATUS_KEYS)[number], number> {
  const f = words(bytesOf(reply));
  return Object.fromEntries(STATUS_KEYS.map((k, i) => [k, f[i]])) as Record<(typeof STATUS_KEYS)[number], number>;
}

function fletcher(ws: number[]): number {
  let s1 = 0;
  let s2 = 0;
  for (const w of ws) {
    s1 = (s1 + w) >>> 0;
    s2 = (s2 + s1) >>> 0;
  }
  return (s1 ^ s2) >>> 0;
}

function frame(seq: number, payload: number[]): number[] {
  const hdr = ((0xb0 << 24) | (payload.length << 16) | (seq & 0xffff)) >>> 0;
  return [hdr, ...payload, fletcher([hdr, ...payload])];
}

/** What the callback sees when a module stores one word on every block: every record carries it, the heartbeat steps by 1, and a module call counts in every block. */
const feed = (ws: number[], beat0 = 100) => ws.map((w, i) => `rec ${beat0 + i} ${i + 1} 0 ${w} 7`);

test('records that carry a word and the counters', () => {
  const out = run([
    'rec 11 1 0 111 9', // the first record only sets the baseline
    'rec 12 2 0 222 9', // one beat later, a new call: word 222
    'rec 13 3 0 333 9',
    'rec 13 3 0 333 9', // the same record again: a repeat
    'rec 14 3 0 555 9', // new but no new call: idle
    'rec 18 4 0 666 9', // a jump of 4: three records missed
    'rec 19 4 1 777 9', // the send route's counter also counts
    'cmd 50',
    'cmd 51 0000000000' + '05',
  ]);
  expect(out[0]).toBe('reg 50 3');
  expect(out[1]).toBe('init 0');
  const s = status(out[2]!);
  expect([s.blocks, s.records, s.drops, s.repeats, s.idle, s.words]).toEqual([7, 5, 3, 1, 1, 4]);
  const raw = bytesOf(out[3]!);
  expect(words(raw.subarray(0, 8))).toEqual([4, 0]);
  expect(words(raw.subarray(8))).toEqual([222, 333, 666, 777]);
}, 60_000);

test('the ring stops when full and counts overruns and reset empties it', () => {
  const cap = 24576;
  const out = run([
    ...feed(Array.from({ length: cap + 5 }, (_, i) => i + 1), 1), // the first word only sets the baseline
    'cmd 50',
    'cmd 52',
    'cmd 50',
  ]);
  let s = status(out[2]!);
  expect([s.words, s.overruns, s.cap]).toEqual([cap, 4, cap]);
  expect(out[3]!.startsWith('reply 0')).toBe(true);
  s = status(out[4]!);
  expect([s.words, s.overruns, s.blocks]).toEqual([0, 0, 0]);
}, 60_000);

test('frames are checked and errors are counted', () => {
  const f = Array.from({ length: 10 }, (_, n) => frame(n, Array.from({ length: 12 }, (_, k) => n * 7 + k)));
  // a partial frame first: no error is counted for it
  const stream = [0x1234, 0xb00c0000, 0x55, ...f.slice(0, 4).flat(), ...f[5]!]; // frame 4 missing: a sequence error
  const bad = [...f[6]!];
  bad.splice(5, 1); // a dropped word: the frame fails its checksum
  stream.push(...bad, ...f[7]!);
  const rep = [...f[8]!];
  rep.splice(3, 0, rep[3]!); // a repeated word
  stream.push(...rep, ...f[9]!, ...f[9]!.slice(0, 6)); // an unfinished frame at the end waits
  let s = status(run([...feed(stream, 1), 'cmd 50'])[2]!);
  expect(s.frames_ok).toBe(4 + 1 + 1 + 1); // 0-3, 5, 7, 9
  expect(s.seq_errors).toBeGreaterThanOrEqual(1);
  expect(s.cks_errors).toBe(2);
  expect(s.parsed).toBe(stream.length - 1 - 6); // the first word is the baseline; the unfinished frame is left for later
  // a clean stream: no error of either kind; 0x77 is the baseline
  const clean = [0x77, ...Array.from({ length: 20 }, (_, n) => frame(n, Array(12).fill(n))).flat()];
  s = status(run([...feed(clean, 1), 'cmd 50'])[2]!);
  expect([s.frames_ok, s.seq_errors, s.cks_errors]).toEqual([20, 0, 0]);
}, 60_000);

test('read limits and fini clears the callback', () => {
  const out = run([
    ...feed([1, 2, 3, 4], 1),
    'cmd 51 00000001' + '0002',
    'cmd 51 00000009' + '0002',
    'cmd 51 00',
    'cmd 51 00000000' + 'ffff',
    'fini',
  ]);
  expect(words(bytesOf(out[2]!))).toEqual([3, 1, 3, 4]);
  expect(words(bytesOf(out[3]!))).toEqual([3, 9]); // past the end: no words
  expect(out[4]).toBe('reply -50 '); // a body of the wrong length
  expect(bytesOf(out[5]!).length).toBe(8 + 4 * 3); // a count above what the ring holds is cut
  expect(out[6]).toBe('fini 1');
}, 60_000);
