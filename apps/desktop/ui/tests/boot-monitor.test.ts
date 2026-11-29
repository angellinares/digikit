import { createRoot, createSignal } from 'solid-js';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { DkBootReport, DkInfoFull, DkSession } from '@digi/dk-session';
import { BOOT_LEVEL } from '@digi/dk-session/gen_host_dir';
import { CMD } from '@digi/dk-session/gen_proto';
import type { Target, TargetBinding } from '@digi/workbench-core/transfer/target.ts';
import { createBootMonitor } from '../src/boot-monitor.ts';
import type { LogInput } from '../src/log-core.ts';

function info(boot?: Partial<DkBootReport>, safe = false): DkInfoFull {
  return {
    protocol: 1,
    runtime_version: 1,
    runtime: 1,
    caps: null,
    port: 'dt2',
    free_bytes: 0,
    max_chunk: 0,
    upload_open: false,
    safe_mode: safe,
    card_read_only: false,
    log_sink: false,
    fault_found: false,
    card_sectors: null,
    card_state: null,
    card_guard: null,
    image_id: null,
    svc_abi: null,
    fw_id: null,
    ...(boot && {
      boot: {
        sequence: 7,
        counter: 0,
        reason: BOOT_LEVEL.SAFE_NONE,
        coreCause: BOOT_LEVEL.CORE_NONE,
        stable: false,
        selected: 2,
        loaded: 0,
        results: [1, 1],
        ...boot,
      },
    }),
  };
}

function fakeTarget(target: Target, first: DkInfoFull) {
  const read = vi.fn<DkSession['info']>().mockResolvedValue(first);
  const request = vi.fn<DkSession['request']>().mockRejectedValue(new Error('Settings unavailable'));
  const session = { info: read, request } as unknown as DkSession;
  const binding = {
    target,
    check() {},
    beforeLeave: () => () => true,
    session: vi.fn<TargetBinding['session']>().mockResolvedValue(session),
  } satisfies TargetBinding;
  return { binding, read, request };
}

let dispose: (() => void) | undefined;
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  dispose?.();
  dispose = undefined;
  vi.useRealTimers();
});

function monitor(start: TargetBinding) {
  const [binding, select] = createSignal(start);
  const [enabled, enable] = createSignal(true);
  const [generation, setGeneration] = createSignal(1);
  const [shown, show] = createSignal(true);
  const entries: LogInput[] = [];
  const message = createRoot((clean) => {
    dispose = clean;
    return createBootMonitor({ binding, enabled, generation, push: (rows) => entries.push(...rows), shown });
  });
  return { entries, message, select, enable, setGeneration, show };
}

test('logs settled results once per emulator generation, even before the boot is stable', async () => {
  const emu = fakeTarget({ kind: 'emulator' }, info({}));
  const { entries, message, setGeneration } = monitor(emu.binding);
  await vi.advanceTimersByTimeAsync(0);
  expect(entries).toHaveLength(0);
  expect(message()).toBeUndefined();

  emu.read.mockResolvedValue(info({ loaded: 1, results: [0, 1] }));
  await vi.advanceTimersByTimeAsync(2000);
  expect(entries).toHaveLength(0);

  emu.read.mockResolvedValue(info({ loaded: 1, results: [0, -8] }));
  await vi.advanceTimersByTimeAsync(2000);
  expect(entries).toMatchObject([
    { source: 'emulator', level: 'error', text: 'Emulator boot: 1/2 modules loaded, 1 failed' },
  ]);
  expect(message()).toBeUndefined();

  emu.read.mockResolvedValue(info({ stable: true, loaded: 1, results: [0, -8] }));
  await vi.advanceTimersByTimeAsync(2000);
  expect(entries).toHaveLength(1);

  emu.read.mockResolvedValue(info({}));
  setGeneration(2);
  await vi.advanceTimersByTimeAsync(0);
  expect(entries).toHaveLength(1);
  emu.read.mockResolvedValue(info({ stable: true, loaded: 2, results: [0, 0] }));
  await vi.advanceTimersByTimeAsync(2000);
  expect(entries[1]?.text).toBe('Emulator boot: 2/2 modules loaded');
  expect(entries[1]?.level).toBe('info');
  expect(entries[1]?.detail).toContain('stable=true');
});

test('a legacy runtime without debug logs once per observed safe stint and keeps its warning on a timeout', async () => {
  const midi = fakeTarget({ kind: 'midi', port: 'A' }, info(undefined, true));
  const { entries, message, setGeneration } = monitor(midi.binding);
  await vi.advanceTimersByTimeAsync(0);
  expect(message()).toBe('Safe mode: reason unavailable');
  expect(entries).toMatchObject([
    { source: 'device', level: 'error', text: 'MIDI: A boot: Safe mode: reason unavailable' },
  ]);

  setGeneration(2);
  await vi.advanceTimersByTimeAsync(1000);
  expect(midi.read).toHaveBeenCalledTimes(1);
  midi.read.mockRejectedValueOnce(new Error('Device timed out'));
  await vi.advanceTimersByTimeAsync(5000);
  expect(message()).toBe('Safe mode: reason unavailable');
  expect(entries).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(5000);
  expect(entries).toHaveLength(1);

  midi.read.mockResolvedValue(info());
  await vi.advanceTimersByTimeAsync(5000);
  expect(message()).toBeUndefined();
  expect(entries).toHaveLength(1);
  midi.read.mockResolvedValue(info(undefined, true));
  await vi.advanceTimersByTimeAsync(5000);
  expect(entries).toHaveLength(2);
  expect(midi.request).toHaveBeenCalledTimes(2);
});

test('switching targets clears the warning, ignores a late reply, and keeps the prior boot deduplication', async () => {
  const a = fakeTarget(
    { kind: 'midi', port: 'A' },
    info({ reason: BOOT_LEVEL.SAFE_CORE_ONLY, coreCause: BOOT_LEVEL.CORE_MISSING }),
  );
  a.request.mockResolvedValueOnce(faultReply('dsp'));
  const b = fakeTarget({ kind: 'midi', port: 'B' }, info());
  const { entries, message, select } = monitor(a.binding);
  await vi.advanceTimersByTimeAsync(0);
  expect(message()).toBe('Core only: system package missing');
  expect(entries[0]?.detail).toContain('Last saved fault: DSP STOP in FX, FX SEND STEP 3 (raw: 0x00600304)');

  let resolve!: (info: DkInfoFull) => void;
  a.read.mockImplementationOnce(() => new Promise((done) => (resolve = done)));
  await vi.advanceTimersByTimeAsync(5000);
  select(b.binding);
  expect(message()).toBeUndefined();
  resolve({ ...info({ sequence: 8, reason: BOOT_LEVEL.SAFE_DSP }), fault_found: true });
  await vi.advanceTimersByTimeAsync(0);
  expect(a.request).toHaveBeenCalledTimes(1);
  expect(message()).toBeUndefined();
  expect(entries).toHaveLength(1);

  select({ ...a.binding });
  await vi.advanceTimersByTimeAsync(0);
  expect(message()).toBe('Core only: system package missing');
  expect(entries).toHaveLength(1);
});

test('pauses probing while hidden or disabled and disposes the scheduled poll', async () => {
  const emu = fakeTarget({ kind: 'emulator' }, info({ reason: BOOT_LEVEL.SAFE_COUNTER, counter: 2 }));
  const { message, enable, setGeneration, show } = monitor(emu.binding);
  show(false);
  await vi.advanceTimersByTimeAsync(4000);
  expect(emu.binding.session).toHaveBeenCalledTimes(1);
  expect(emu.read).not.toHaveBeenCalled();
  show(true);
  await vi.advanceTimersByTimeAsync(2000);
  expect(message()).toBe('Safe mode: two boots ended before the stable period');

  enable(false);
  expect(message()).toBe('Safe mode: two boots ended before the stable period');
  setGeneration(2);
  expect(message()).toBeUndefined();
  await vi.advanceTimersByTimeAsync(4000);
  expect(emu.binding.session).toHaveBeenCalledTimes(2);
  enable(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(emu.binding.session).toHaveBeenCalledTimes(3);

  dispose?.();
  await vi.advanceTimersByTimeAsync(4000);
  expect(emu.binding.session).toHaveBeenCalledTimes(3);
});

function faultReply(kind: 'dsp' | 'panic') {
  const encode = new TextEncoder();
  const key = encode.encode('dk/fault');
  const record = new Uint8Array(18 + 1 + key.length + 2 + 40);
  record.set(encode.encode('DKST'));
  new DataView(record.buffer).setUint32(10, record.length);
  record[18] = key.length;
  record.set(key, 19);
  const lengthAt = 19 + key.length;
  new DataView(record.buffer).setUint16(lengthAt, 40);
  const faultAt = lengthAt + 2;
  const fault = new DataView(record.buffer, faultAt);
  fault.setUint32(0, 0x464c5431); // FLT1
  fault.setUint32(4, (kind === 'dsp' ? 2 : 3) | (3 << 8) | (4 << 16)); // FX send, CALL
  fault.setUint32(12, 3);
  fault.setUint32(16, 0x600304);
  record.set(encode.encode('test/fx'), faultAt + 24);
  const body = new Uint8Array(10 + record.length);
  new DataView(body.buffer).setUint32(6, record.length);
  body.set(record, 10);
  return { cmd: CMD.SETTINGS, seq: 0, status: 0, body };
}

test.each([
  [BOOT_LEVEL.SAFE_DSP, 'dsp', 'panic', 'DSP stopped during the previous run', 'DSP STOP in FX, FX SEND STEP 3'],
  [BOOT_LEVEL.SAFE_PANIC, 'panic', 'dsp', 'runtime panic during the previous run', 'CPU PANIC in FX'],
] as const)(
  'boot reason %d reads a matching saved fault even when INFO has no fault flag',
  async (reason, kind, stale, warning, summary) => {
    const reply = (sequence: number) => info({ sequence, reason, results: [-8, 1] });
    const midi = fakeTarget({ kind: 'midi', port: 'A' }, reply(7));
    midi.request.mockResolvedValueOnce(faultReply(kind)).mockResolvedValueOnce(faultReply(stale));
    const { entries, message } = monitor(midi.binding);
    await vi.advanceTimersByTimeAsync(0);
    expect(message()).toBe(`Safe mode: ${warning}`);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.detail).toContain('results=[-8, 1]');
    expect(entries[0]?.detail).toContain(`Last saved fault: ${summary} (raw: 0x00600304)`);

    midi.read.mockResolvedValue(reply(8));
    await vi.advanceTimersByTimeAsync(5000);
    expect(entries).toHaveLength(2);
    expect(entries[1]?.detail).toContain('sequence=8');
    expect(entries[1]?.detail).not.toContain('Last saved fault:');

    midi.read.mockResolvedValue(reply(9));
    await vi.advanceTimersByTimeAsync(5000);
    expect(entries).toHaveLength(3);
    expect(entries[2]?.detail).toContain('sequence=9');
    expect(entries[2]?.detail).not.toContain('Last saved fault:');
  },
);
