// digikit/debug: the module's logic on the host. The C file is compiled with fakes of the runtime imports (sink, clock, peek ranges, track
// types, `dk_log_event`) and driven through the sink and the three commands. It checks the level filter (default and per module, errors always
// kept), the ring and its paging, PEEK's range rules, LOGCFG, the track watch and what fini clears. No firmware, no emulator.
import { buildCHarness } from '@digi/test-support/c-harness';
import { describe, expect, test } from 'vitest';
import { DEBUG, ERR, INFO, TRACE, ev, log, logKind, replyBytes, unpack } from './debug-reply.ts';

const MOD = 'modules/tool/digikit/debug';
const SRC = `${MOD}/src/c`;
const SETUP_DONE = logKind('SETUP_DONE'); // debug.c names it K_SETUP_DONE

const harness = () =>
  buildCHarness({
    sources: [`${MOD}/tests/debug-host.c`, `${SRC}/heap-monitor.c`, `${SRC}/view-observer.c`, `${SRC}/parameter-observer.c`],
    includes: [SRC, 'sdk/include'],
    warnings: [],
    optimize: '-O1',
  });
const heapUnit = () =>
  buildCHarness({ sources: [`${MOD}/tests/heap-monitor-host.c`], includes: [SRC], warnings: ['-Wall', '-Werror'] });

const T = 60_000;
const run = (lines: string[], args: string[] = []) => harness().run({ input: lines, args, timeoutMs: T }).lines;
const heapRun = (lines: string[]) => heapUnit().run({ input: lines, timeoutMs: T }).lines;
const code = (reply: string) => reply.split(/\s+/)[1];
const codes = (replies: string[]) => replies.map(code);

describe('commands', () => {
  test('init registers the range and the sink and fini clears it', () => {
    expect(run(['fini', 'setupreg'])).toEqual(['reg 32 3 30 2 27 1', 'init 0 1', 'fini 1 1', 'setupreg 10 1']);
  }, T);

  test('view observation is opt-in debug and has a separate snapshot', () => {
    const out = run([
      'cmd 34 0103ffffffffffffffff', // debug log level alone never reads the view
      'view 100 200',
      'slot',
      'viewreads',
      'cmd 34 0501',
      'slot',
      'cmd 34 04',
      'slot',
      'view 101 201',
      'slot',
      'cmd 32 00000000',
      'cmd 34 0500',
      'view 102 202',
      'slot',
      'viewreads',
    ]);
    expect(out).toContain('viewreads 0');
    expect(out).toContain('viewreads 3');
    const replies = out.filter((row) => row.startsWith('reply'));
    expect(unpack('4B3I', replyBytes(replies[1]!))).toEqual([1, 1, 1, 0, 1, 0, 0]);
    expect(unpack('4B3I', replyBytes(replies[2]!))).toEqual([1, 1, 1, 1, 1, 100, 200]);
    const { events } = log(replies[3]!);
    expect(events).toHaveLength(1);
    expect(events[0]!.slice(2)).toEqual([logKind('VIEW_CHANGED'), DEBUG, 100, 101, 200, 201, 1]);
  }, T);

  test('unsupported view readback does not start observing', () => {
    const out = run(['viewport 0', 'cmd 34 04', 'cmd 34 0501', 'slot', 'viewreads']);
    expect(out.slice(2)).toEqual(['reply 16 01000000000000000000000000000000', 'reply -1 ', 'viewreads 0']);
  }, T);

  test('parameter observer scopes changes to an armed generation', () => {
    const out = run([
      'cmd 34 0103ffffffffffffffff',
      'parameter 3',
      'slot',
      'parameterreads',
      'cmd 34 06020023',
      'cmd 34 07020023',
      'slot',
      'cmd 34 08',
      'cmd 34 0900000002', // a stale owner cannot stop this watch
      'parameter 91',
      'slot',
      'slot',
      'cmd 32 00000000',
      'cmd 34 0900000001',
      'parameter 142',
      'slot',
      'parameterreads',
    ]);
    expect(out).toContain('parameterreads 0');
    expect(out).toContain('parameterreads 3');
    const replies = out.filter((row) => row.startsWith('reply'));
    expect(unpack('4B3i', replyBytes(replies[3]!))).toEqual([1, 7, 2, 0, 1, 3, 35]);
    const { events } = log(replies[5]!);
    expect(events).toHaveLength(1);
    expect(events[0]!.slice(2)).toEqual([logKind('VALUE_CHANGED'), DEBUG, 2, 35, 3, 91, 1]);
  }, T);

  test('parameter observer refuses an unavailable key without polling', () => {
    const out = run(['cmd 34 06030023', 'cmd 34 07030023', 'slot', 'parameterreads']);
    expect(out.slice(2)).toEqual(['reply 16 01000300000000000000000000000023', 'reply -1 ', 'parameterreads 0']);
  }, T);
});

describe('profile', () => {
  const ROWS = 8 + 3 + 4; // module records (limits.max modules), service phases, polls
  const PHASE = 0x100;
  const POLL = 0x200;

  const profileState = (reply: string) => {
    const raw = replyBytes(reply);
    expect(raw).toHaveLength(36);
    return unpack('BIH', raw);
  };
  const profileElapsed = (reply: string) => unpack('Q', replyBytes(reply), 7)[0];
  const profileRows = (reply: string) => {
    const raw = replyBytes(reply);
    const [first = 0, n = 0] = unpack('HB', raw);
    expect(raw).toHaveLength(3 + 16 * n);
    return { first, rows: Array.from({ length: n }, (_, i) => unpack('IQI', raw, 3 + 16 * i)) };
  };
  const ZERO = [0, 0, 0];

  test('start sets the span sink and stop clears it', () => {
    const out = run(['sinkstat', 'cmd 30 00', 'cmd 30 01', 'sinkstat', 'cmd 30 02', 'sinkstat']);
    expect(out[2]).toBe('sink 0 0');
    expect(profileState(out[3]!)).toEqual([0, 150000000, ROWS]);
    expect(profileState(out[4]!)).toEqual([1, 150000000, ROWS]);
    expect(out[5]).toBe('sink 1 1');
    expect(profileState(out[6]!)).toEqual([0, 150000000, ROWS]);
    expect(out[7]).toBe('sink 0 0');
  }, T);

  test('state names the poll owners', () => {
    const out = run(['poll 0 3 12345678', 'poll 2 255 4000', 'cmd 30 00']);
    const raw = replyBytes(out[2]!);
    expect(raw).toHaveLength(36);
    expect(unpack('BI', raw, 15)).toEqual([3, 0x12345678]);
    expect(unpack('BI', raw, 20)).toEqual([0, 0]); // an empty slot
    expect(unpack('BI', raw, 25)).toEqual([255, 0x4000]);
    expect(raw.subarray(30, 35)).toEqual(Buffer.alloc(5));
  }, T);

  test('span clock reads the counter and fini clears the sink', () => {
    const out = run(['cmd 30 01', 'setclk 12345', 'readclk', 'fini']);
    expect(out[3]).toBe('clk 12345');
    expect(out[4]).toBe('fini 1 1');
  }, T);

  test('start without a clock is refused', () => {
    const out = run(['cmd 30 01', 'cmd 30 00', 'sinkstat'], ['noclock']);
    expect(code(out[2]!)).toBe('-60');
    expect(profileState(out[3]!)[0]).toBe(0);
    expect(out[4]).toBe('sink 0 0');
  }, T);

  test('start gets the runtime busy code', () => {
    const out = run(['cmd 30 01', 'cmd 30 00'], ['busy']);
    expect(code(out[2]!)).toBe('-12');
    expect(profileState(out[3]!)[0]).toBe(0);
  }, T);

  test('bad op and body', () => {
    const out = run(['cmd 30 05', 'cmd 30', 'cmd 31 00', 'cmd 31 00000000']);
    expect(codes(out.slice(2))).toEqual(['-60', '-50', '-50', '-50']);
  }, T);

  test('spans add up per owner and unknown owners are ignored', () => {
    const out = run([
      'cmd 30 01',
      'span 3 100 1',
      'span 3 40 1',
      'span 3 70 2',
      `span ${PHASE + 1} 9 3`,
      `span ${POLL + 2} 5 1`,
      `span ${POLL + 4} 99 1`, // no such poll
      `span ${PHASE + 3} 99 1`, // no such phase
      'span 8 99 1', // between the modules and the phases
      'span 4096 99 1',
      'cmd 31 0000',
    ]);
    const { first, rows } = profileRows(out[3]!);
    expect(first).toBe(0);
    expect(rows).toHaveLength(ROWS);
    expect(rows[3]).toEqual([4, 280, 100]);
    expect(rows[8 + 1]).toEqual([3, 27, 9]);
    expect(rows[8 + 3 + 2]).toEqual([1, 5, 5]);
    rows.forEach((r, i) => {
      if (![3, 9, 13].includes(i)) expect(r).toEqual(ZERO);
    });
  }, T);

  test('sum is 64 bits', () => {
    const big = 0xf0000000;
    const out = run(['cmd 30 01', `span 0 ${big} 3`, 'cmd 31 0000']);
    const { rows } = profileRows(out[3]!);
    expect(rows[0]).toEqual([3, 3 * big, big]);
    expect(rows[0]![1]).toBeGreaterThan(2 ** 32);
  }, T);

  test('reset zeroes the table in both states', () => {
    const out = run([
      'cmd 30 01',
      'span 1 7 2',
      'cmd 30 03', // running
      'cmd 31 0000',
      'cmd 30 02',
      'cmd 30 03', // stopped
      'cmd 31 0000',
    ]);
    for (const r of profileRows(out[4]!).rows) expect(r).toEqual(ZERO);
    expect(profileState(out[3]!)[0]).toBe(1);
    for (const r of profileRows(out.at(-1)!).rows) expect(r).toEqual(ZERO);
  }, T);

  test('read pages and refuses a first row past the end', () => {
    const out = run([
      'cmd 30 01',
      'span 5 11 1',
      'span 9999 1 1',
      'cmd 31 0004',
      'cmd 31 000e',
      `cmd 31 ${ROWS.toString(16).padStart(4, '0')}`,
      `cmd 31 ${(ROWS + 1).toString(16).padStart(4, '0')}`,
    ]);
    let page = profileRows(out[3]!);
    expect(page.first).toBe(4);
    expect(page.rows).toHaveLength(ROWS - 4);
    expect(page.rows[1]).toEqual([1, 11, 11]);
    page = profileRows(out[4]!);
    expect(page.first).toBe(ROWS - 1);
    expect(page.rows).toHaveLength(1);
    expect(code(out[5]!)).toBe('-63');
    expect(code(out[6]!)).toBe('-63');
  }, T);

  test('elapsed counts clock ticks across wraps while running', () => {
    const out = run([
      'setclk 4000000000',
      'cmd 30 01',
      'cmd 30 00', // 0
      'setclk 4000000100',
      'cmd 30 00', // 100
      'setclk 3000000000', // wrapped, then 3000000000 - 4000000100 mod 2^32
      'modtick',
      'setclk 3000000010',
      'cmd 30 02', // stop reads the clock once more
      'setclk 5',
      'cmd 30 00', // stopped: frozen
      'cmd 30 03', // reset zeroes it
    ]);
    const wrapped = (((3000000000 - 4000000100) % 2 ** 32) + 2 ** 32) % 2 ** 32;
    expect([3, 4].map((i) => profileElapsed(out[i]!))).toEqual([0, 100]);
    expect(profileElapsed(out[5]!)).toBe(100 + wrapped + 10);
    expect(profileElapsed(out[6]!)).toBe(100 + wrapped + 10);
    expect(profileElapsed(out[7]!)).toBe(0);
  }, T);

  describe('trace', () => {
    const startGeneration = (reply: string) => {
      const raw = replyBytes(reply);
      expect(raw).toHaveLength(40);
      expect(raw[0]).toBe(1);
      expect(raw[35]).toBe(1);
      const generation = unpack('I', raw, 36)[0]!;
      expect(generation).toBeTruthy();
      return generation;
    };
    const tracePage = (reply: string) => {
      const raw = replyBytes(reply);
      const [version, gen, total, dropped, hz, first, count] = unpack('BIHIIHB', raw);
      expect(version).toBe(1);
      expect(gen).not.toBe(0);
      expect(raw).toHaveLength(18 + 16 * count!);
      return {
        fields: [gen, total, dropped, hz, first],
        events: Array.from({ length: count! }, (_, i) => unpack('IQI', raw, 18 + 16 * i)),
      };
    };
    const traceRead = (generation = 0, first = 0, version = 1) => {
      const body = Buffer.alloc(7);
      body.writeUInt8(version, 0);
      body.writeUInt32BE(generation, 1);
      body.writeUInt16BE(first, 5);
      return `cmd 31 ${body.toString('hex')}`;
    };

    test('an old runtime still profiles without the span extension', () => {
      const out = run(['cmd 30 00', 'cmd 30 04', 'cmd 30 01', 'span 2 10 2', 'cmd 30 02', 'cmd 31 0000', traceRead()], ['old-runtime']);
      expect(replyBytes(out[2]!)[35]).toBe(0);
      expect(out[3]!.startsWith('reply -60')).toBe(true);
      expect(profileRows(out[6]!).rows[2]).toEqual([2, 20, 10]);
      expect(out[7]!.startsWith('reply -60')).toBe(true);
    }, T);

    test('retains start order across tick wrap and nested spans', () => {
      const out = run([
        'setclk 4294967280',
        'cmd 30 04',
        traceRead(), // read while running
        'setclk 3',
        `trace ${POLL + 2} 4294967295 3`, // inner span completes first
        'setclk 17',
        `trace ${PHASE + 1} 4294967288 24`,
        'trace 3 4294967279 12', // began before start
        'setclk 4000000000',
        'modtick',
        'setclk 30',
        'trace 4 20 10', // second wrap, with a start offset wider than 32 bits
        'cmd 30 02',
        traceRead(),
        traceRead(0, 0, 2),
      ]);
      expect(out[3]!.startsWith('reply -53')).toBe(true);
      const { fields, events } = tracePage(out[5]!);
      expect(fields).toEqual([startGeneration(out[2]!), 3, 1, 150000000, 0]);
      expect(events).toEqual([
        [PHASE + 1, 8, 24],
        [POLL + 2, 15, 3],
        [4, 2 ** 32 + 36, 10],
      ]);
      expect(out[6]!.startsWith('reply -60')).toBe(true);
    }, T);

    test('recovers the start if duration plus emit delay wraps', () => {
      const out = run(['setclk 100', 'cmd 30 04', 'setclk 4000000000', 'modtick', 'setclk 101', 'trace 2 100 4294967294', 'cmd 30 02', traceRead()]);
      expect(tracePage(out.at(-1)!).events).toEqual([[2, 0, 4294967294]]);
    }, T);

    test('rejects a generation from a previous module load', () => {
      const old = startGeneration(run(['cmd 30 04']).at(-1)!);
      const out = run(['cmd 30 04', 'cmd 30 02', traceRead(old)], ['later-load']);
      expect(out.at(-1)!.startsWith('reply -53')).toBe(true);
    }, T);

    test('pages pin a frozen generation and report buffer loss', () => {
      const capture = ['cmd 30 04'];
      for (let i = 0; i < 260; i++) capture.push(`setclk ${i + 2}`, `trace ${i % 2} ${i} 2`);
      capture.push('cmd 30 02', traceRead());
      const generation = startGeneration(run(['cmd 30 04']).at(-1)!);
      const out = run([
        ...capture,
        traceRead(generation, 53),
        traceRead(generation, 106),
        traceRead(generation, 159),
        traceRead(generation, 212),
        traceRead(generation, 256),
        traceRead(generation, 257),
        'cmd 30 03',
        traceRead(generation),
        traceRead(),
      ]);
      const events: number[][] = [];
      out.slice(4, 10).forEach((reply, i) => {
        const page = tracePage(reply);
        expect(page.fields).toEqual([generation, 256, 4, 150000000, [0, 53, 106, 159, 212, 256][i]]);
        events.push(...page.events);
      });
      expect(events).toEqual(Array.from({ length: 256 }, (_, i) => [i % 2, i, 2]));
      expect(out[10]!.startsWith('reply -63')).toBe(true);
      expect(out[12]!.startsWith('reply -53')).toBe(true);
      const last = tracePage(out[13]!);
      expect(last.fields[0]).not.toBe(generation);
      expect(last.fields.slice(1)).toEqual([0, 0, 150000000, 0]);
      expect(last.events).toEqual([]);
    }, T);

    test('requires an explicit start and a running reset starts a new window', () => {
      const out = run([
        'cmd 30 01',
        'setclk 10',
        'span 1 3 2',
        'cmd 30 02',
        traceRead(),
        'cmd 30 01',
        'setclk 20',
        'cmd 30 04',
        'setclk 30',
        'trace 1 25 5',
        'cmd 30 04', // repeat start leaves the generation intact
        'cmd 30 03',
        'setclk 35',
        'trace 2 28 7', // began before reset
        'setclk 45',
        'trace 5 40 5',
        'cmd 30 04', // same capture, new generation after reset
        'cmd 30 02',
        traceRead(),
      ]);
      expect(out[4]!.startsWith('reply -53')).toBe(true);
      const before = startGeneration(out[6]!);
      expect(startGeneration(out[7]!)).toBe(before);
      const after = startGeneration(out[9]!);
      expect(after).not.toBe(before);
      const { fields, events } = tracePage(out.at(-1)!);
      expect(fields).toEqual([after, 1, 1, 150000000, 0]);
      expect(events).toEqual([[5, 10, 5]]);
    }, T);

    test('a new aggregate run invalidates the previous trace', () => {
      const out = run(['cmd 30 04', 'cmd 30 02', traceRead(), 'cmd 30 01', 'cmd 30 02', traceRead(), 'cmd 30 04', 'cmd 30 02', traceRead()]);
      const old = startGeneration(out[2]!);
      expect(tracePage(out[4]!).fields[0]).toBe(old);
      expect(out[7]!.startsWith('reply -53')).toBe(true);
      const fresh = startGeneration(out[8]!);
      expect(fresh).not.toBe(old);
      expect(tracePage(out[10]!).fields[0]).toBe(fresh);
    }, T);
  });

  describe('dsp stats', () => {
    const dspReply = (reply: string) => {
      const raw = replyBytes(reply);
      const [version, flags, gen, rows, sweep, sweeps, gaps, ignored] = unpack('BBBBIIII', raw);
      expect([version, rows]).toEqual([1, 16]);
      const words = unpack(`${(raw.length - 20) / 4}I`, raw, 20);
      expect(words).toHaveLength(flags! & 2 ? 100 : 0);
      return { flags, gen, sweep, counts: [sweeps, gaps, ignored], words };
    };

    test('start takes the span channel and sends the control', () => {
      const out = run(['sinkstat', 'dspctl', 'cmd 27 00', 'cmd 27 01', 'sinkstat', 'dspctl', 'cmd 27 02', 'sinkstat', 'dspctl']);
      expect(out.slice(2, 4)).toEqual(['sink 0 0', 'ctl 0 0 0']);
      expect(dspReply(out[4]!)).toEqual({ flags: 0, gen: 0, sweep: 0, counts: [0, 2, 3], words: [] }); // off: no sweep, the mirror's counters
      expect(dspReply(out[5]!)).toEqual({ flags: 1, gen: 0, sweep: 0, counts: [0, 2, 3], words: [] }); // on, no sweep yet
      expect(out.slice(6, 8)).toEqual(['sink 1 1', 'ctl 1 0 1']); // start owns the channel, as PROFILE_STATE start does
      expect(dspReply(out[8]!).flags).toBe(0);
      expect(out.slice(9)).toEqual(['sink 1 1', 'ctl 0 0 2']); // stopping the DSP counters keeps the spans
    }, T);

    test('reply carries the sweep when one is complete', () => {
      const out = run(['cmd 27 01', 'dspsweep 3', 'cmd 27 00']);
      const r = dspReply(out[3]!);
      expect([r.flags, r.gen, r.sweep, r.counts]).toEqual([3, 0, 3, [3, 2, 3]]);
      expect(r.words).toEqual(Array.from({ length: 100 }, (_, i) => 3000 + i));
    }, T);

    test('clear is a new generation and needs the span channel', () => {
      const out = run(['cmd 27 03', 'dspctl', 'cmd 27 01', 'cmd 27 03', 'dspctl', 'cmd 27 02', 'cmd 27 03', 'dspctl']);
      // without the span channel nothing could be sent: refused
      expect(out[2]!.startsWith('reply -53')).toBe(true);
      expect(out[3]).toBe('ctl 0 0 0');
      const start = dspReply(out[4]!); // start sends the generation
      expect([start.flags, start.gen]).toEqual([1, 0]);
      expect(dspReply(out[5]!).gen).toBe(1);
      expect(out[6]).toBe('ctl 1 1 2');
      // stopped, the spans still on: the new generation reaches the DSP with on = 0
      expect(dspReply(out[8]!).gen).toBe(2);
      expect(out[9]).toBe('ctl 0 2 4');
    }, T);

    test('stops with the spans and with the module', () => {
      const out = run(['cmd 27 01', 'cmd 30 02', 'dspctl', 'cmd 27 01', 'fini', 'dspctl']);
      expect(out[4]).toBe('ctl 0 0 2'); // PROFILE_STATE stop stops the DSP counters before it gives up the channel
      expect(dspReply(out[5]!).flags).toBe(1);
      expect(out.slice(6)).toEqual(['fini 1 1', 'ctl 0 0 4']); // fini stops them too
    }, T);

    test('start gets the runtime busy code and bad bodies are refused', () => {
      const out = run(['cmd 27 01', 'cmd 27 00', 'cmd 27 09', 'cmd 27', 'cmd 27 0001'], ['busy']);
      expect(code(out[2]!)).toBe('-12'); // another module owns the span channel
      expect(dspReply(out[3]!).flags).toBe(0);
      expect(out[4]!.startsWith('reply -60')).toBe(true); // an op past clear
      expect(out[5]!.startsWith('reply -50')).toBe(true); // a body of another length
      expect(out[6]!.startsWith('reply -50')).toBe(true);
    }, T);
  });
});

describe('log', () => {
  test('events are numbered from one and read back in order', () => {
    const out = run(['clock 77', ev(5, INFO, 10), ev(6, INFO, 11), 'cmd 32 00000000']);
    const { oldest, newest, events } = log(out[2]!);
    expect([oldest, newest]).toEqual([1, 2]);
    expect(events.map((e) => [e[0], e[1], e[2], e[3]! & 1, e[4]])).toEqual([
      [1, 77, 5, 0, 10],
      [2, 77, 6, 0, 11],
    ]);
    // from a later sequence number
    expect(log(run([ev(5, INFO), ev(6, INFO), 'cmd 32 00000002'])[2]!).events.map((e) => e[0])).toEqual([2]);
    // nothing logged yet
    const empty = log(run(['cmd 32 00000000'])[2]!);
    expect([empty.oldest, empty.newest]).toEqual([0, 0]);
  }, T);

  test('level filter default and per module and errors always pass', () => {
    const src2 = 2 << 8;
    const out = run([
      ev(1, DEBUG, 1), // above the default level (info): dropped
      ev(2, INFO, 2),
      ev(3, ERR, 3),
      ev(4, DEBUG | src2, 4), // module record 1: no level of its own, default
      'cmd 34 0100ff03ffffffffffff', // default 0 (errors only), record 1: debug
      ev(5, INFO, 5), // dropped now
      ev(6, DEBUG | src2, 6), // kept: its own level is debug
      ev(7, TRACE | src2, 7), // above it
      ev(8, ERR, 8), // an error passes at level 0
      'cmd 32 00000000',
      'cmd 34 00',
    ]);
    expect(log(out.at(-2)!).events.map((e) => e[4])).toEqual([2, 3, 6, 8]);
    // the last byte: the module is loaded
    expect(replyBytes(out.at(-1)!)).toEqual(Buffer.from([0, 0xff, 3, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 1]));
  }, T);

  test('logcfg refuses bad input and has no debug switch', () => {
    const out = run([
      'cmd 34', // no op
      'cmd 34 02', // the old debug switch is gone
      'cmd 34 01ff' + 'ff'.repeat(8), // level above 4
      'cmd 34 0102' + '05' + 'ff'.repeat(7), // a module level above 4
      'cmd 34 01' + '02', // too short
      'cmd 34 00',
    ]);
    expect(codes(out.slice(2, 7))).toEqual(['-50', '-60', '-60', '-60', '-50']);
    expect(out[7]!.startsWith('reply 10 02ffffffffffffffff01')).toBe(true);
  }, T);

  test('the ring keeps 512 and pages 27 events a reply', () => {
    const lines = [...Array.from({ length: 600 }, (_, i) => ev(9, INFO, i + 1)), 'cmd 32 00000000', 'cmd 32 00000100', 'cmd 32 000001e0'];
    const out = run(lines);
    const first = log(out.at(-3)!);
    expect([first.oldest, first.newest]).toEqual([89, 600]);
    expect(first.events).toHaveLength(27);
    expect(first.events[0]![0]).toBe(89);
    expect(log(out.at(-2)!).events.map((e) => e[0]).slice(0, 2)).toEqual([256, 257]); // one reply of 27 from 0x100
    expect(log(out.at(-1)!).events.map((e) => e[0]).at(-1)).toBe(506);
  }, T);
});

describe('peek', () => {
  test('reads inside the ranges only', () => {
    const out = run(['peekmem 10', 'cmd 33 000010000004', 'cmd 33 0000103c0004', 'cmd 33 0000103d0004', 'cmd 33 00000fff0001']);
    expect(out[2]!.split(/\s+/).slice(1)).toEqual(['10', '000010000004' + '0a0b0c0d']);
    expect(out[3]!.split(/\s+/)[2]!.slice(12)).toBe('46474849'); // bytes 60 to 63: the end of the range
    expect(out[4]!.startsWith('reply -63')).toBe(true); // one byte past the end
    expect(out[5]!.startsWith('reply -63')).toBe(true); // one byte below
  }, T);

  test('refusals', () => {
    const out = run([
      'range 4096 8192',
      'cmd 33 00000fff0001',
      'cmd 33 00001ffe0004',
      'cmd 33 000010000000',
      'cmd 33 000010000201',
      'cmd 33 ffffffff0002',
      'cmd 33 00',
    ]);
    expect(codes(out.slice(2))).toEqual(['-63', '-63', '-63', '-63', '-63', '-50']);
  }, T);
});

describe('watches', () => {
  test('track watch logs a change after the baseline and waits for the project', () => {
    const out = run([
      'noproject',
      'clock 0',
      'slot', // the first pass: starts the timer
      'clock 3000',
      'slot', // no project yet: nothing
      'project',
      'track 2 5',
      'clock 3030',
      'slot', // the baseline: no event
      'track 2 7',
      'clock 3040',
      'slot', // not due yet
      'clock 3060',
      'slot', // the change
      'cmd 32 00000000',
    ]);
    const { events } = log(out.at(-1)!);
    // the param watch baseline (track 0 is selected, info level) comes at the first pass after the track watch started; the machine change follows
    expect(events.map((e) => [e[2], e[4], e[5], e[6]])).toEqual([
      [42, 0, 0xffffffff, 0],
      [26, 2, 5, 7],
    ]);
    expect(events.map((e) => (e[3]! >> 1) & 7)).toEqual([2, 2]); // info
  }, T);

  test('param watch logs a changed word and takes the snapshot again on a new track', () => {
    const out = run([
      'cmd 34 0103ffffffffffffffff', // default level debug
      'project',
      'sel 3',
      'word 5 -100',
      'clock 0',
      'slot', // the first pass: starts the timer
      'clock 3030',
      'slot', // the track watch starts
      'slot', // the baseline of the words: one baseline event
      'word 5 32512',
      'word 70 1',
      'slot', // two changes
      'slot', // no change
      'sel 4',
      'word 5 7',
      'slot', // another track: the snapshot is taken again (a baseline event)
      'sel -1',
      'word 5 8',
      'slot', // no record (a kit is loading): nothing
      'sel 4',
      'slot', // the record is back: the snapshot again (a baseline event)
      'word 5 9',
      'slot',
      'cmd 32 00000000',
    ]);
    const changes = log(out.at(-1)!)
      .events.filter((e) => e[2] === 42)
      .map((e) => e.slice(4, 9));
    const B = 0xffffffff; // a baseline: the snapshot was taken (first pass, new track, record back)
    expect(changes).toEqual([
      [3, B, 0, 0, 0],
      [3, 5, 0xffffff9c, 32512, 0],
      [3, 70, 0, 1, 0],
      [4, B, 0, 0, 0],
      [4, B, 0, 0, 0],
      [4, 5, 8, 9, 0],
    ]);
  }, T);
});

describe('setup', () => {
  const READY = ['clock 0', 'slot', 'clock 3000', 'slot']; // the track watch has its baseline: the project is scanned
  const done = (out: string[]) => log(out.at(-1)!).events.filter((e) => e[2] === SETUP_DONE);

  test('queues the request and the UI pass performs it and logs the result', () => {
    const out = run([
      ...READY,
      'setupres 0',
      'cmd 10 010305', // machine type 5 on track 3
      'setupcalls', // not yet: the UI task performs it
      'clock 3010',
      'slot',
      'setupcalls',
      'cmd 10 020106', // filter type 6 on track 1: the next request takes the next seq
      'clock 3020',
      'slot',
      'setupcalls',
      'cmd 32 00000000',
    ]);
    expect(out.slice(2, 7)).toEqual(['reply 1 01', 'setup 0 0 0 0', 'setup 1 1 3 5', 'reply 1 02', 'setup 2 2 1 6']);
    const events = done(out);
    expect(events.map((e) => e.slice(4, 9))).toEqual([
      [1, 3, 5, 1, 0],
      [2, 1, 6, 2, 0],
    ]);
    expect(events.map((e) => (e[3]! >> 1) & 7)).toEqual([2, 2]); // info
  }, T);

  test('refuses while one is queued and takes the next after the pass', () => {
    const out = run([
      ...READY,
      'cmd 10 010105',
      'cmd 10 010206', // queued: refused, and it did not replace the first
      'slot',
      'setupcalls',
      'cmd 10 010206',
    ]);
    expect(out.slice(2, 6)).toEqual([
      'reply 1 01',
      'reply -12 ', // DK_E_BUSY
      'setup 1 1 1 5',
      'reply 1 02',
    ]);
  }, T);

  test('refuses a bad body, op or track and queues nothing', () => {
    const out = run([
      ...READY,
      'cmd 10', // empty
      'cmd 10 0103', // too short
      'cmd 10 01030500', // too long
      'cmd 10 000305', // op 0
      'cmd 10 030305', // op 3
      'cmd 10 011005', // track 16
      'slot',
      'setupcalls',
    ]);
    expect(out.slice(2, 9)).toEqual(['reply -50 ', 'reply -50 ', 'reply -50 ', 'reply -60 ', 'reply -60 ', 'reply -60 ', 'setup 0 0 0 0']);
  }, T);

  test('logs the status the runtime gave when it refuses', () => {
    const out = run([...READY, 'setupres -53', 'cmd 10 010101', 'slot', 'cmd 32 00000000']);
    expect(done(out).map((e) => e.slice(4, 9))).toEqual([[1, 1, 1, 1, 0xffffffcb]]); // -53, DK_E_STATE
  }, T);

  test('is refused until the track watch has its baseline', () => {
    const out = run([
      'noproject',
      'clock 0',
      'slot', // the first pass
      'cmd 10 010305', // before anything is scanned
      'clock 3000',
      'slot', // no project yet: no baseline
      'cmd 10 010305',
      'project',
      'clock 3060',
      'slot', // the baseline
      'cmd 10 010305',
    ]);
    expect(out.slice(2, 5)).toEqual(['reply -53 ', 'reply -53 ', 'reply 1 01']); // DK_E_STATE, then queued
  }, T);

  test('a request pending at fini is logged as cancelled and never runs', () => {
    const out = run([...READY, 'cmd 10 010305', 'fini', 'setupcalls']);
    // SETUP_DONE with DK_E_AGAIN (-72) goes to the runtime's ring: the sink is already cleared
    expect(out.slice(2, 6)).toEqual(['reply 1 01', `late ${SETUP_DONE} -72`, 'fini 1 1', 'setup 0 0 0 0']);
  }, T);
});

describe('heap monitor', () => {
  const HEAP_CHANGED = logKind('HEAP_CHANGED');
  const HEAP_INTERVAL = 750;

  test('reads nothing while off', () => {
    expect(heapRun(['heap 1 100 50', 'tick', 'clock 5000', 'tick', 'state'])).toEqual(['state reads=0 events=0 last=0,0,0 on=0 changed=0']);
  }, T);

  test('logs once on enable then only on change', () => {
    const out = heapRun([
      'heap 0 100 50',
      'enable',
      'tick',
      'state',
      `clock ${HEAP_INTERVAL}`,
      'tick',
      'state',
      'heap 0 90 50',
      `clock ${2 * HEAP_INTERVAL}`,
      'tick',
      'state',
      'heap 2 90 50', // only a flag changed
      `clock ${3 * HEAP_INTERVAL}`,
      'tick',
      'state',
    ]);
    expect(out).toEqual([
      'state reads=1 events=1 last=0,100,50 on=1 changed=1',
      'state reads=2 events=1 last=0,100,50 on=1 changed=0',
      'state reads=3 events=2 last=0,90,50 on=1 changed=0',
      'state reads=4 events=3 last=2,90,50 on=1 changed=0',
    ]);
  }, T);

  test('samples at most once per interval', () => {
    const out = heapRun([
      'heap 0 100 50',
      'enable',
      'tick',
      'heap 0 80 50',
      `clock ${HEAP_INTERVAL - 1}`,
      'tick',
      'state',
      `clock ${HEAP_INTERVAL}`,
      'tick',
      'state',
    ]);
    expect(out).toEqual([
      'state reads=1 events=1 last=0,100,50 on=1 changed=1',
      'state reads=2 events=2 last=0,80,50 on=1 changed=0',
    ]);
  }, T);

  test('logs again after off and on and stops while off', () => {
    const out = heapRun(['heap 0 100 50', 'enable', 'tick', 'disable', `clock ${HEAP_INTERVAL}`, 'tick', 'state', 'enable', 'tick', 'state']);
    expect(out).toEqual([
      'state reads=1 events=1 last=0,100,50 on=0 changed=1',
      'state reads=2 events=2 last=0,100,50 on=1 changed=1',
    ]);
  }, T);

  test('retries a failed read at the next interval without an event', () => {
    const out = heapRun(['heap 0 100 50', 'rc -3', 'enable', 'tick', 'state', 'rc 0', `clock ${HEAP_INTERVAL}`, 'tick', 'state']);
    expect(out).toEqual([
      'state reads=1 events=0 last=0,0,0 on=1 changed=1',
      'state reads=2 events=1 last=0,100,50 on=1 changed=0',
    ]);
  }, T);

  test('logcfg switches the monitor and the module tick logs its samples', () => {
    const out = run([
      'heap 1 4096 1024',
      'cmd 34 0a',
      'modtick',
      'heapreads',
      'cmd 34 0b01',
      'cmd 34 0a',
      'modtick',
      'heapreads',
      'cmd 32 00000000',
      'heap 0 2048 1024',
      'clock 750',
      'modtick',
      'cmd 34 0b00',
      'clock 1500',
      'modtick',
      'heapreads',
      'cmd 34 0b02',
      'cmd 34 0b',
    ]).slice(2); // after the registration and init lines
    expect(out[0]).toBe('reply 1 00');
    expect(out[1]).toBe('heapreads 0');
    expect(out.slice(2, 4)).toEqual(['reply 1 01', 'reply 1 01']);
    expect(out[4]).toBe('heapreads 1');
    const heap = log(out[5]!).events.filter((e) => e[2] === HEAP_CHANGED);
    expect(heap.map((e) => e.slice(4, 7))).toEqual([[1, 4096, 1024]]);
    expect(out[6]).toBe('reply 1 00');
    expect(out[7]).toBe('heapreads 2');
    expect(out.slice(8)).toEqual(['reply -60 ', 'reply -50 ']);
  }, T);
});
