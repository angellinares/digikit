// core/sample-pool, Digitone II object: the allocator, the page protocol and the whole ColdFire transport on the host.
//
// pool_alloc.h and pool_wire.h are firmware-free and compile as they are. The transport (cf/dn2/pool.c, xfer.c and send.c, unchanged) runs
// against tests/fixtures/sample-pool-dn2/harness.c: stand-ins for the store, the block clock, the SampleLoader worker, the LP0 port and the
// runtime's completion call, plus a small model of the DSP receiver that decodes the pages from the port halves, writes them into a DDR
// array and answers through the real reply hook. The harness runs the block interrupt, the UI task and the worker job on one simulated clock.
// What the emulator must still show (DSP code, firmware calls, timing) is listed in docs/design/dn2-sample-pool.md section 6.
import { buildCHarness } from '@digi/test-support/c-harness';
import { describe, expect, test } from 'vitest';

const POOL = 'runtime/platform/sample-pool';
const TESTS = `${POOL}/tests`;
const BUILD = { includes: [`${POOL}/src`, 'runtime/core/include'], std: null, optimize: '-O1' } as const;
const SLOW = 90_000;

const nw = (phys: number) => 0x10000000 + ((phys - 0x80000000) >> 2);

test(
  'allocator',
  () => {
    const out = buildCHarness({ ...BUILD, sources: [`${TESTS}/pool-alloc-host.c`] }).run().lines;
    const base = 0x80531000;
    expect(nw(base)).toBe(0x1014c400);
    expect(out).toEqual([
      // ranges: the full 256 MiB is fine; below the stock writes, unaligned, empty, unaligned size and past the alias are refused
      'init 0 -1 -1 -1 -1 -1',
      `big pages 65536 extents 1 frames ${65536 * 2048}`,
      'plane 1 1 2 71',
      // 3000 frames stereo = 2 pages a plane; the right plane starts 2 pages (2,048 words) after the left one; mono has l == r
      `stereo 0 idx 0 first 0 plane 2 l ${nw(base).toString(16)} r ${(nw(base) + 2048).toString(16)} ch 2 frames 3000 rate 48000 token 1`,
      'mono 0 first 4 l==r 1 token 2',
      'inv 1',
      'hole n_ext 2',
      `merged n_ext 1 frames ${64 * 2048}`,
      // eviction: the table is full of ready blocks; released ones are evicted oldest first, and only as many as the request needs
      // (2, 0 and 3: the first run that fits is 32..63; block 1 stays cached; the new block reuses table entry 0)
      'full -2',
      `cached frames ${64 * 2048}`,
      'evict 0 first 32 entry 0 cached 3 free 0 0',
      'inv2 1',
      // the largest run: free and cached pages count, a ready block splits them
      'run 34',
      'run2 44',
      'run3 64',
      // identity is size, hash kind and hash; a ready share keeps the token; a cache hit starts a new life
      'new 0 refs 1',
      'share 1 same 1 refs 2 token same 1',
      'other size 0 differ 1',
      'other kind 0',
      'one release state 2 refs 1',
      'two releases state 3 refs 0',
      'a third is ignored 3',
      'cache hit 1 same 1 new token 1 current old 0 new 1',
      'no id 0',
      'tokens -3',
      // the table holds 64 blocks; nothing more fits and the books stay exact through 20,000 random operations
      'table 64 next -2 inv 1',
      'fuzz 1 20000',
    ]);
  },
  SLOW,
);

test(
  'wire protocol',
  () => {
    const out = buildCHarness({ ...BUILD, sources: [`${TESTS}/pool-wire-host.c`] }).run().lines;
    expect(out).toEqual([
      'tag d0100005 255 34567 734',
      // new, repeat, next sequence missed, a gap of two, wrap 255 -> 0, bad prefix, index outside the range
      'rule 0 1 5 5 0 4 4',
      'ack 1 1 5 3 10002 402',
      'bad magic 0',
      'bad version 0',
      'bad status 0',
      'torn done', // no single changed half passes the checksum (a changed half would print "torn N accepted")
      'snap empty 0',
      'snap 1 5',
      'snap odd 0',
      // the receiver must be armed within 200 ms (300 blocks) of the start
      'wait 0 0',
      'armed timeout -1',
      // the next tag follows the last accepted sequence number (4 -> 5), whatever an earlier load did
      'ready 1 next d0500006',
      'pending 0 0',
      'resend at 176 3',
      'acked 2 base 11 next d0600007',
      // an error with the old error count is not ours; a new one ends the load (tag errors are format errors)
      'stale 0 new -3 other -4',
      'count same 0 other page 0 unarmed 0',
      'deadline 3 3 3 -1 dead -2',
      'wrap 0 -1',
      // pcm 0x10020 bytes stereo = 16392 frames; extra bytes after the PCM, no trailer and reserved bytes pass; a PCM length past the file,
      // flag, rate and partial frame are format errors; mono 0x10022 = 32785
      'hdr 0 16392 2 size 0 notrailer 0 short -5 stereo flag 2 -5 rate -5 reserved 0 frame -5 mono 0 32785 1',
      // chunk (channels, frames, c): stereo 0 reads 17 sectors, stereo 2 starts at sector 32 with the 904 frames left, mono 1 at sector 8
      'chunk 0 17 64 2048 32 8 64 904 8 9 64 2048 0 9 64 2048',
      // 30 sizes: 110 reads (at most 15 mono or 7 stereo chunks each) and 1,293 pages; every chunk once, in order, inside its read
      'spans bad 0 reads 110 pages 1293',
      'pages bad 0',
    ]);
  },
  SLOW,
);

describe('transport', () => {
  const FREE_ALL = 256 * 2048; // the harness range is 256 pages
  const exe = () =>
    buildCHarness({
      ...BUILD,
      defines: ['SP_PORT_HOST'],
      sources: [`${POOL}/src/cf/dn2/pool.c`, `${POOL}/src/cf/dn2/xfer.c`, `${POOL}/src/cf/dn2/send.c`, 'tests/fixtures/sample-pool-dn2/harness.c'],
    });
  let built: ReturnType<typeof exe> | undefined;
  const scenario = (name: string, ...args: (string | number)[]) => {
    built ??= exe();
    const out = built.run({ args: [name, ...args.map(String)] }).lines;
    // 0xabc + 16: the boot wire length the DSP builds its descriptors with
    expect(out[0]).toBe('wire 2764');
    return out.slice(1);
  };

  test(
    'stereo and mono',
    () => {
      // QUEUED, then done OK after 4 pages; first page 0x80531000 = DDR word 0x1014c400, the right plane 2 pages (2,048 words) on;
      // planes in DDR equal the file's L and R and the pad is zero; page order L0 R0 L1 R1 with sequence numbers 1 to 4
      expect(scenario('stereo')).toEqual([
        'rc 1 done 1 0 sends 4',
        'h id=0 frames=3000 ch=2 rate=48000 l=1014c400 r=1014cc00',
        `planes 3 check 0 free ${FREE_ALL - 4 * 2048}`,
        'tags d0100000 d0200002 d0300001 d0400003',
      ]);
      expect(scenario('mono')).toEqual([
        'rc 1 done 1 0 req 7 sends 3',
        'h id=0 frames=5000 ch=1 rate=48000 l=1014c400 r=1014c400',
        'planes 1',
        'tags d0100000 d0200001 d0300002',
      ]);
      // exactly 2 full pages a plane (no pad), and one mono frame (a page that is all pad)
      expect(scenario('exact')).toEqual(['done 2 0 0 sends 5 planes 3 1']);
    },
    SLOW,
  );

  test('sharing and cache', () => {
    // a second load of the same file is DONE at once: no page, same planes, the first handle stays valid until both are released
    expect(scenario('dedup')).toEqual([
      'second rc 0 sends 0 same 1 token 1 0',
      'after one release check 0 0',
      `after two release check -15 free ${FREE_ALL}`,
    ]);
    // a released block stays cached: reselect is DONE without a transfer, a new life (old handle stale), content intact
    expect(scenario('cache')).toEqual(['rc 0 sends 0 same 1 tokens differ 1 old -15 new 0 planes 3', 'still ready 0']);
    // 138 pages do not fit twice; a cached block counts as room; the load evicts it, and a reload of the evicted file transfers again
    expect(scenario('evict')).toEqual([
      `a 0 free ${(256 - 138) * 2048}`,
      'b while a is ready: -16',
      `free with a cached ${FREE_ALL}`,
      'b rc 1 done 0 planes 3 a stale -15',
      'a again rc 1',
      'a sends 138 planes 3',
    ]);
    // 400 pages in five loads: the sequence number wraps and every load still lands right
    expect(scenario('many')).toEqual(['sends 400 bad 0 last seq 144']);
  }, SLOW);

  test('faults', () => {
    // a lost page is resent after 50 ms with the same tag
    expect(scenario('resend')).toEqual(['done 1 0 sends 5 planes 3 tag0 d0100000 tag1 d0100000']);
    // an accepted page whose acknowledgement is late (replies stop for 80 ms with page 2 in flight): the resend is a repeat and is not counted twice
    expect(scenario('lostack')).toEqual(['done 1 0 sends 5 count 4 planes 3']);
    // the receiver rejects a tag: E_FORMAT, the block is freed, the next load works
    expect(scenario('dsperr')).toEqual([`a -5 free ${FREE_ALL}`, 'b 0 planes 3']);
    // a dead receiver: E_READ, and so is every later load
    expect(scenario('dead')).toEqual(['a -3 sends 0', 'next -3']);
    // nothing is acknowledged: the page, three resends, then E_READ at 4 x 75 blocks (the job lasts 301: one block until the first reply);
    // the block is freed
    expect(scenario('timeout')).toEqual([`a -3 sends 4 job blocks 301 free ${FREE_ALL}`]);
    // a receiver that never arms: E_READ after 200 ms (300 blocks), nothing sent
    expect(scenario('unarmed')).toEqual(['a -3 sends 0 job blocks 299']);
    // an acknowledgement with a bad checksum is no acknowledgement
    expect(scenario('garble')).toEqual(['a -3 sends 0']);
    // a card read fails in the middle of a load (the second read, after 14 pages): E_READ, nothing in flight, the block is freed
    expect(scenario('readfail')).toEqual([`a -3 sends 14 free ${FREE_ALL}`]);
    expect(scenario('badfile')).toEqual(['missing -1 bad -5', `free ${FREE_ALL}`]);
    expect(scenario('tokens')).toEqual(['rc -48']);
  }, SLOW);

  test('cancel', () => {
    // request 2 never started: E_LOST once; request 1 loads normally; request 3 is cancelled with its second page in flight: that page is
    // settled, no third page goes out, the result is E_LOST and the pages are free again (the 4 of request 1 stay)
    expect(scenario('cancel')).toEqual([
      'done 2: 2 -15, 1 0',
      'a planes 3 b blocks 0',
      'c done 3: 3 -15 sends 2',
      `free ${FREE_ALL - 4 * 2048}`,
    ]);
    // cancelled during the job's first card read: nothing is sent; the next load works
    expect(scenario('cancelread')).toEqual([`done 1 -15 sends 0 reads 2 free ${FREE_ALL}`, 'b 0 planes 3']);
    // cancelled with page 1 in flight and its reply late: the page is acknowledged first (the receiver counted it), then the load ends
    expect(scenario('settle')).toEqual(['done 1 -15 sends 1 count 1']);
  }, SLOW);

  test('store leases', () => {
    // a store lease from dkpool_load to the end of its request: held while queued and running, ended by DONE, a failed header, a read error and a
    // cancel (queued, or running); a missing file and a full lease table take none and the full table fails the load cleanly (E_POOL, no request
    // kept: the next load works); every end names a live lease (bad ends 0)
    expect(scenario('lease')).toEqual([
      'queued rc 1 live 1',
      'done 0 live 0',
      'missing rc -1 live 0',
      'bad rc -5 live 0',
      'two queued live 2',
      'after cancel of a queued one live 0',
      'running live 1',
      'cancelled running live 0',
      'read fail -3 live 0',
      'table full rc -16 live 0',
      'then ok rc 1 done 0 live 0 bad ends 0',
    ]);
  }, SLOW);

  test('window step after the file changed', () => {
    // the load's lease is over, so the file may be replaced: the window step leases the path for its reads, compares extent, size and hash with the
    // loaded file, and reads nothing at the old extent when they differ (the sectors may be another file's now); the lease ends on every path
    expect(scenario('window')).toEqual([
      'same file rc 0 cursor 3000 live 0',
      'replaced rc -17 reads 0 live 0',
      'deleted rc -17 reads 0 live 0',
      'pool still ready 0',
    ]);
  }, SLOW);

  test('job and worker', () => {
    // one job per load, queued on the worker with the std::function layout, run one at a time; every completion comes from the UI tick
    // (not from the job and not from dkpool_load); the port sees only whole, well-formed words
    expect(scenario('worker')).toEqual(['queued 2 runs 2 name 1 layout 1 done 2 outside 0 planes 3 1', 'bad port 0 stuck 0']);
    // no worker (the getter returns 0): nothing is posted, the load ends with E_READ at the next tick, the block is freed
    expect(scenario('noworker')).toEqual([`a -3 queued 0 free ${FREE_ALL}`]);
  }, SLOW);

  test('raw sender', () => {
    // a tag d0 12 34 56 is sent as the bytes 56 34 12 d0 (least significant first), each as `byte << 8 | 0x80` and `byte << 8`; a page
    // whose first word is bytes 01 06 0b 10 goes out as 10 0b 06 01; 1,025 words; the model checks every word's command and pairs
    const out = scenario('wire');
    expect(out[0]).toBe('send 0');
    expect(out[1]?.trim().split(/\s+/)).toEqual([
      '5680', '5600', '3480', '3400', '1280', '1200', 'd080', 'd000',
      '1080', '1000', '0b80', '0b00', '0680', '0600', '0180', '0100',
    ]);
    expect(out[2]).toBe('sent tag d0123456 page first 01 06 0b 10 last fc bad 0 words 1025');
    // a port that stops answering ends the send after 8,192 reads of one word (the bound), with an error
    expect(out[3]).toBe('stuck send -1 max polls 8192 reads');
    // in a load: the stuck page is lost, counted, sent again after 50 ms, and the load completes
    expect(scenario('stuck')).toEqual(['done 1 0 stuck 1 max polls 8192 sends 4 planes 3']);
  }, SLOW);

  test('card reads', () => {
    // stereo 144,000 frames = 71 chunks: 11 reads of 7 chunks (113 sectors; the next read starts at sector 112), the last one 640 frames
    // (6 sectors at 1120); mono 5,000 frames: one read of 20 sectors; mono 60,000 frames = 30 chunks: 15 (121 sectors), then 15 from sector 120
    expect(scenario('ranges')).toEqual([
      'a reads 11 first 0/113 112/113 last 1120/6 planes 3',
      'b reads 1 0/20 planes 1',
      'c reads 2 0/121 120/115 planes 1',
    ]);
  }, SLOW);

  test('page rate', () => {
    const rate = (uiPeriod: number, latency: number, sendUs: number) => {
      const out = scenario('slowui', uiPeriod, latency, sendUs);
      expect(out[0]).toBe('done 0 pages 142 reads 12 planes 3');
      return 142 / (Number(out[1]?.trim().split(/\s+/)[2]) / 1e6);
    };
    // The pump runs on the worker and does not wait for the UI pass: the job takes the same time with a UI pass every 5 or 400 blocks
    // (3 ms, 267 ms) as every 50. A page costs its send time plus the wait for the next reply: with the DSP answering one frame (667 us)
    // after a page, about one page per frame; two or three frames of latency give half or a third. Even a send of 890 us (the slow end
    // of the 0.29 to 0.89 ms estimate) with three frames of latency stays above 300 pages/s.
    const base = rate(50, 1, 300);
    expect(base).toBeGreaterThan(1100);
    expect(base).toBeLessThan(1300);
    expect(Math.abs(rate(5, 1, 300) - base)).toBeLessThan(0.01 * base);
    expect(Math.abs(rate(400, 1, 300) - base)).toBeLessThan(0.01 * base);
    expect(rate(50, 2, 300)).toBeGreaterThan(600);
    expect(rate(50, 2, 300)).toBeLessThan(700);
    expect(rate(50, 3, 300)).toBeGreaterThan(420);
    expect(rate(50, 3, 300)).toBeLessThan(500);
    // the send is longer than a frame: the next reply is two frames away
    expect(rate(50, 1, 890)).toBeGreaterThan(600);
    expect(rate(50, 1, 890)).toBeLessThan(700);
    expect(rate(50, 3, 890)).toBeGreaterThan(300);
    expect(rate(50, 3, 890)).toBeLessThan(400);
  }, SLOW);
});
