// The classification of tools/nx/status: slot holders, waiters, over-by, stale pids, leftovers and WHY IDLE, over a fake
// process table and fake files (no real process or build artifact is read).
import { describe, expect, it } from 'vitest';
import { busyShare } from '../status/machine.mjs';
import { etimeSeconds, parsePs } from '../status/processes.mjs';
import { takeSnapshot } from '../status/snapshot.mjs';
import { whyIdle } from '../status/why.mjs';

const NOW = Date.parse('2026-12-01T10:00:00Z');
const LANE = '/lanes/alpha';
const SLOTS = '/clone/.git/emu-slots';

const fakeIo = (files, alivePids) => ({
  readdir: (dir) => {
    const names = Object.keys(files)
      .filter((f) => f.startsWith(`${dir}/`) && !f.slice(dir.length + 1).includes('/'))
      .map((f) => f.slice(dir.length + 1));
    return names.length ? names : undefined;
  },
  read: (file) => files[file],
  alive: (pid) => alivePids.includes(pid),
});

const ps = (rows) =>
  rows.map(([pid, ppid, cpu, rss, etime, cmd]) => `${pid} ${ppid} ${cpu} ${rss} ${etime} ${cmd}`).join('\n');

const deps = (over = {}) => ({
  io: fakeIo({}, []),
  now: NOW,
  ps: '',
  self: 1,
  worktrees: [LANE, '/lanes/beta'],
  slotDir: SLOTS,
  benchDir: '/clone/out/.benchlock.d',
  cores: { total: 16, performance: 12, efficiency: 4 },
  load: 3,
  busy: { overall: 20 },
  capacity: 12,
  reserve: 4,
  ...over,
});

const holder = (pid, target, ageS, mode = 'zero', cores = 1) => ({
  [`${SLOTS}/slot-${pid}`]: String(pid),
  [`${SLOTS}/holder-${pid}.json`]: JSON.stringify({ target, lane: LANE, mode, cores, at: NOW - ageS * 1000 }),
});

describe('process table', () => {
  it('parses etime and ps rows', () => {
    expect(etimeSeconds('02-02:30:23')).toBe(2 * 86400 + 2 * 3600 + 30 * 60 + 23);
    expect(etimeSeconds('12:56')).toBe(776);
    expect(parsePs('  12 1 3.5 4096 00:05 /usr/bin/x --flag a b')).toEqual([
      { pid: 12, ppid: 1, cpu: 3.5, rssKb: 4096, ageS: 5, command: '/usr/bin/x --flag a b' },
    ]);
  });
});

describe('busy share', () => {
  const cpu = (idle, busy) => ({ times: { idle, user: busy } });
  it('splits performance and efficiency cores by their order', () => {
    const before = [cpu(0, 0), cpu(0, 0), cpu(0, 0)];
    const after = [cpu(0, 100), cpu(100, 0), cpu(50, 50)];
    expect(busyShare(before, after, { performance: 2, efficiency: 1 })).toEqual({ overall: 50, p: 50, e: 50 });
    expect(busyShare(before, after, { performance: 3, efficiency: 0 })).toEqual({ overall: 50 });
  });
});

describe('snapshot', () => {
  it('classifies holders with cpu of the emulator below them, last pass and over-by', () => {
    const files = {
      ...holder(100, 'p:test-device--a', 400),
      ...holder(200, 'p:test-device--b', 100, 'sharc', 3),
      [`${SLOTS}/durations/p_test-device--a`]: '200',
      [`${SLOTS}/durations/p_test-device--b`]: '200',
    };
    const s = takeSnapshot(
      deps({
        io: fakeIo(files, [100, 200]),
        ps: ps([
          [100, 50, 0, 5000, '07:00', 'node tools/devtools/emu-slot.mjs -- x'],
          [101, 100, 0, 5000, '07:00', 'node vitest'],
          [102, 101, 87.5, 90000, '07:00', '/o/release/digi-emud --run-dir /tmp/r'],
          [200, 50, 0, 5000, '01:40', 'node tools/devtools/emu-slot.mjs -- y'],
          [202, 200, 250, 90000, '01:40', '/o/release/digi-emud-nodsp --run-dir /tmp/s'],
        ]),
      }),
    );
    const [a, b] = s.emulators.sort((x, y) => x.pid - y.pid);
    expect(a).toMatchObject({
      target: 'p:test-device--a',
      cpu: 87.5,
      lastPassS: 200,
      over: true,
      overByS: 200,
      emulatorPids: [102],
    });
    expect(b).toMatchObject({ mode: 'sharc', cores: 3, cpu: 250, over: false, overByS: undefined });
    expect(s.machine.emulatorCores).toEqual({ used: 4, budget: 12 });
    expect(s.machine.admit).toEqual({ zero: 5, sharc: 7 });
  });

  it('ignores holders and waiters with dead pids, and holders without identity still show', () => {
    const files = {
      ...holder(100, 't:a', 10),
      [`${SLOTS}/slot-1`]: '555', // old-format lock, live pid, no sidecar
      [`${SLOTS}/slot-2`]: '999', // dead
      [`${SLOTS}/wait-777.1`]: JSON.stringify({ at: NOW - 5000, cores: 1 }),
      [`${SLOTS}/wait-888.1`]: JSON.stringify({ at: NOW - 5000, cores: 1 }), // dead waiter
    };
    const s = takeSnapshot(deps({ io: fakeIo(files, [100, 555, 777]) }));
    expect(s.emulators.map((e) => e.pid).sort()).toEqual([100, 555]);
    expect(s.emulators.find((e) => e.pid === 555)).toMatchObject({ target: undefined, mode: 'zero', cores: 1 });
    expect(s.waiting.map((w) => w.pid)).toEqual([777]);
  });

  it('reads waiters with their decision and longest wait first', () => {
    const files = {
      [`${SLOTS}/wait-1.1`]: JSON.stringify({
        at: NOW - 10_000,
        cores: 3,
        target: 'x:t',
        lane: LANE,
        mode: 'sharc',
        decision: { idle: 5.2, needed: 7, reason: 'idle 5.2 < 7 (reserve 4 + 3)' },
      }),
      [`${SLOTS}/wait-2.1`]: JSON.stringify({ at: NOW - 60_000, cores: 1, target: 'y:t', lane: LANE }),
      [`${SLOTS}/wait-2.1.tmp`]: '{',
    };
    const s = takeSnapshot(deps({ io: fakeIo(files, [1, 2]) }));
    expect(s.waiting.map((w) => w.target)).toEqual(['y:t', 'x:t']);
    expect(s.waiting[1]).toMatchObject({ mode: 'sharc', idle: 5.2, needed: 7, waitedS: 10 });
    expect(s.why).toContain('idle 5.2 < 7');
  });

  it('matches a launcher to its log by pid and counts tasks', () => {
    const log = '✔  nx run a:test-host\n✖  nx run b:test-host\n✔  nx run c:lint  [local cache]\n';
    const files = { [`${LANE}/out/runs/nx/2026-12-01T09-00-00-000Z-4242.log`]: log };
    const s = takeSnapshot(
      deps({
        io: fakeIo(files, []),
        ps: ps([
          [4242, 1, 1, 90000, '10:00', `node tools/nx/nx.mjs run-many -t test-host`],
          [4243, 4242, 0, 1, '10:00', 'node tools/nx/nx.mjs child'],
        ]),
      }),
    );
    expect(s.runs).toHaveLength(1);
    expect(s.runs[0]).toMatchObject({ pid: 4242, lane: LANE, ageS: 600, tasks: { ok: 2, fail: 1, cached: 1 } });
  });

  it('reports locks without deleting stale files and finds benchlock waiters', () => {
    const dir = '/clone/out/.benchlock.d';
    const files = {
      [`${dir}/10.0.json`]: JSON.stringify({ pid: 10, mode: 'shared', label: 'nx', start: NOW / 1000 - 30 }),
      [`${dir}/11.0.json`]: JSON.stringify({ pid: 11, mode: 'exclusive', label: 'old', start: 1 }),
    };
    const s = takeSnapshot(
      deps({
        io: fakeIo(files, [10]),
        ps: ps([[20, 1, 0, 100, '00:09', 'python -m tools.devtools.benchlock run --exclusive -- bench']]),
      }),
    );
    expect(s.locks.holders).toEqual([{ pid: 10, mode: 'shared', label: 'nx', ageS: 30 }]);
    expect(s.locks.waiting.map((w) => w.pid)).toEqual([20]);
  });

  it('separates devreload run dirs from orphans and ignores emulators that burn cpu or have a parent', () => {
    const e = '/o/release/digi-emud';
    const s = takeSnapshot(
      deps({
        ps: ps([
          [1001, 1, 0, 8000, '01-00:00:00', `${e} --run-dir /c/out/runs/patchkit/run-devreload-x`],
          [1002, 1, 0, 4000, '01-00:00:00', `${e} --run-dir /tmp/digi-run-abc`],
          [1003, 1, 12, 4000, '01:00', `${e} --run-dir /tmp/live`],
          [1004, 77, 0, 4000, '01:00', `${e} --run-dir /tmp/child`],
          [
            1005,
            1,
            3,
            600000,
            '05:00:00',
            `node --conditions development ${LANE}/node_modules/.pnpm/nx@24.0.3/node_modules/nx/dist/src/daemon/server/start.js`,
          ],
        ]),
      }),
    );
    expect(s.leftovers.devreload.map((p) => p.pid)).toEqual([1001]);
    expect(s.leftovers.orphans.map((p) => p.pid)).toEqual([1002]);
    expect(s.leftovers.daemons).toMatchObject([{ pid: 1005, lane: LANE, rssKb: 600000 }]);
  });

  it('lists cargo and busy processes that are not below a slot holder', () => {
    const files = holder(100, 't:a', 10);
    const s = takeSnapshot(
      deps({
        io: fakeIo(files, [100]),
        ps: ps([
          [100, 5, 0, 100, '00:10', 'node emu-slot.mjs'],
          [101, 100, 99, 100, '00:10', 'node busy-under-holder'],
          [300, 1, 160, 100, '00:10', `/h/.cargo/bin/rustc --crate-name x ${LANE}/src/lib.rs`],
          [301, 1, 70, 100, '00:10', 'ffmpeg -i a b'],
          [302, 1, 20, 100, '00:10', 'quiet'],
        ]),
      }),
    );
    expect(s.other.build.map((p) => [p.pid, p.lane])).toEqual([[300, LANE]]);
    expect(s.other.busy.map((p) => p.pid)).toEqual([301]);
  });
});

describe('why idle', () => {
  const base = { emulators: [], waiting: [], runs: [], other: { build: [], busy: [] } };
  it('names the tail when nothing waits and emulators still run', () => {
    expect(whyIdle({ ...base, emulators: [{ target: 'p:t--a' }, { pid: 9 }] })).toBe('tail: p:t--a, pid 9');
  });
  it('gives the idle numbers and the biggest other load for waiters blocked on the idle check', () => {
    const line = whyIdle({
      ...base,
      waiting: [{ idle: 3.2, needed: 7 }],
      other: { build: [{ cpu: 400, command: 'rustc x', lane: '/l/a' }], busy: [] },
    });
    expect(line).toBe('1 waiting on the idle check: idle 3.2 < 7; biggest other load: rustc x 400% in /l/a');
  });
  it('gives the other reasons and the empty cases', () => {
    expect(whyIdle({ ...base, waiting: [{ reason: 'behind a higher-priority waiter' }] })).toContain(
      'behind a higher-priority waiter',
    );
    expect(whyIdle({ ...base, runs: [{}] })).toContain('need no slot');
    expect(whyIdle(base)).toBe('nothing running');
  });
});
