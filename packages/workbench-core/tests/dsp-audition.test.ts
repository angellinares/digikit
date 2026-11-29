import type { Clock, DkInfoFull, DkModule } from '@digi/dk-session';
import { expect, test, vi } from 'vitest';
import { captureEffectTake, type CaptureSource } from '../src/audition/capture';
import type { Target } from '../src/transfer/target';

const module = 'digikit/test-effect';
const emulator: CaptureSource = { kind: 'emulator', session: 9 };
const usb: CaptureSource = { kind: 'usb', input: 'Audio' };
const info: DkInfoFull = {
  protocol: 1,
  runtime_version: 1,
  port: 'test-port',
  free_bytes: 20000,
  max_chunk: 256,
  safe_mode: false,
  upload_open: false,
  runtime: 1,
  caps: null,
  card_read_only: false,
  log_sink: false,
  fault_found: false,
  card_sectors: null,
  card_state: null,
  card_guard: null,
  image_id: '0707070707070707',
  svc_abi: null,
  fw_id: '0909090909090909',
};
const effect: DkModule = {
  index: 1,
  name: module,
  version: 1,
  needs: 0,
  cf_base: 0,
  cf_size: 0,
  dsp_off: 0,
  dsp_len: 0,
  sections: {},
  rows: 0,
  types: [],
  faults: 0,
  guard_off: false,
  effects: [{ row: 2, running: 2, saved: 2, allowed: 3, dflt: 1 }],
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((finish) => (resolve = finish));
  return { promise, resolve };
}

function fixture(source: CaptureSource = emulator, target: Target = { kind: 'emulator' }) {
  const calls: string[] = [];
  const pcm = new ArrayBuffer(8);
  const pause = vi.fn(async (ms: number) => {
    calls.push(`wait ${ms}`);
  });
  const session = {
    info: vi.fn(async () => info),
    modules: vi.fn(async () => [effect]),
    remoteState: vi.fn(async () => ({ enabled: true, format: 1, turnLimit: 1 })),
    remoteKey: vi.fn(async (key: number, down: boolean) => {
      calls.push(`key ${key} ${down ? 'down' : 'up'}`);
    }),
    remoteRelease: vi.fn(async () => {
      calls.push('release remote keys');
    }),
    clock: {
      now: async () => 0,
      pause:
        source.kind === 'usb'
          ? pause
          : vi.fn(async () => {
              throw new Error('Expected emulated time');
            }),
      pauseEmulated: source.kind === 'emulator' ? pause : undefined,
    },
  };
  let onLeave: (() => Promise<void>) | undefined;
  let switching = false;
  const binding = {
    target,
    session: async () => session,
    check() {
      if (switching) throw new Error('The selected target changed.');
    },
    beforeLeave(release: () => Promise<void>) {
      onLeave = release;
      return () => {
        onLeave = undefined;
      };
    },
  };
  async function leave() {
    switching = true;
    await onLeave?.();
    calls.push('link closed');
  }
  const capture = {
    start: vi.fn(async (_source: CaptureSource) => 12),
    finish: vi.fn(async (id: number, cancel: boolean) => {
      calls.push(`${cancel ? 'cancel' : 'finish'} capture ${id}`);
      return pcm;
    }),
  };
  const resolveTrigger = vi.fn<(_info: DkInfoFull, _name: string) => number | undefined>(() => 25);
  const start = (signal?: AbortSignal, clock?: Clock) =>
    captureEffectTake(binding, capture, source, module, resolveTrigger, signal, clock);
  return { calls, pcm, pause, session, capture, start, leave, resolveTrigger };
}

test('an explicit emulator playback clock controls the capture window', async () => {
  const { start, pause } = fixture();
  const pauseEmulated = vi.fn(async (_ms: number) => {});
  await start(undefined, { now: async () => 0, pause: async () => {}, pauseEmulated });
  expect(pause).not.toHaveBeenCalled();
  expect(pauseEmulated.mock.calls.map(([ms]) => ms)).toEqual([180, 150, 1450]);
});

test('refuses a capture source for a different kind of target', async () => {
  const f = fixture(usb);
  await expect(f.start()).rejects.toThrow(/capture source must match/);
  expect(f.session.info).not.toHaveBeenCalled();
  expect(f.capture.start).not.toHaveBeenCalled();
});

test('refuses safe mode, a pending send route, disabled remote, or an unknown key before opening capture', async () => {
  const safe = fixture();
  safe.session.info.mockResolvedValue({ ...info, safe_mode: true });
  await expect(safe.start()).rejects.toThrow(/safe mode/);

  const route = fixture();
  route.session.modules.mockResolvedValue([{ ...effect, effects: [{ ...effect.effects[0]!, saved: 1 }] }]);
  await expect(route.start()).rejects.toThrow(/needs the send route/);

  const remote = fixture();
  remote.session.remoteState.mockResolvedValue({ enabled: false, format: 1, turnLimit: 1 });
  await expect(remote.start()).rejects.toThrow(/Enable Remote Control/);

  const keys = fixture();
  keys.resolveTrigger.mockReturnValue(undefined);
  await expect(keys.start()).rejects.toThrow(/TRIG 1 is unavailable/);

  for (const f of [safe, route, remote, keys]) {
    expect(f.capture.start).not.toHaveBeenCalled();
    expect(f.session.remoteKey).not.toHaveBeenCalled();
  }
});

const sources = [
  { source: emulator, target: { kind: 'emulator' } },
  { source: usb, target: { kind: 'midi', port: 'device' } },
] satisfies { source: CaptureSource; target: Target }[];

test.each(sources)(
  'the $source.kind take waits for capture readiness before triggering',
  async ({ source, target }) => {
    const f = fixture(source, target);
    const opening = deferred<void>();
    const ready = deferred<number>();
    f.capture.start.mockImplementation(() => {
      opening.resolve();
      return ready.promise;
    });
    const result = f.start();
    await opening.promise;
    expect(f.calls).toEqual([]);
    ready.resolve(42);
    await expect(result).resolves.toEqual({
      pcm: f.pcm,
      source,
      sampleRate: 48_000,
      module,
      port: info.port,
      fw_id: info.fw_id,
      image_id: info.image_id,
      route: 'send',
      row: 10,
    });
    expect(f.resolveTrigger).toHaveBeenCalledWith(info, 'TRIG 1');
    expect(f.calls).toEqual(['wait 180', 'key 25 down', 'wait 150', 'key 25 up', 'wait 1450', 'finish capture 42']);
  },
);

test('leaving during capture startup waits to cancel the owned capture', async () => {
  const f = fixture();
  const opening = deferred<void>();
  const ready = deferred<number>();
  f.capture.start.mockImplementation(() => {
    opening.resolve();
    return ready.promise;
  });
  const result = expect(f.start()).rejects.toThrow(/selected target changed/);
  await opening.promise;
  const leaving = f.leave();
  await Promise.resolve();
  expect(f.calls).toEqual([]);
  ready.resolve(42);
  await leaving;
  await result;
  expect(f.calls).toEqual(['cancel capture 42', 'link closed']);
});

test('leaving while the key is held releases it before closing capture and the link', async () => {
  const f = fixture(usb, { kind: 'midi', port: 'device' });
  const holding = deferred<void>();
  const paused = deferred<void>();
  f.pause
    .mockImplementationOnce(async () => {})
    .mockImplementationOnce(() => {
      holding.resolve();
      return paused.promise;
    });
  const result = expect(f.start()).rejects.toThrow(/selected target changed/);
  await holding.promise;
  await f.leave();
  await result;
  paused.resolve();
  expect(f.calls).toEqual(['key 25 down', 'key 25 up', 'cancel capture 12', 'link closed']);
});

test('a failed key press still sends key-up and preserves the playback error when cleanup fails', async () => {
  const f = fixture();
  const failure = new Error('missing key-down acknowledgement');
  f.session.remoteKey.mockRejectedValueOnce(failure).mockRejectedValueOnce(new Error('key-up failed'));
  f.capture.finish.mockRejectedValueOnce(new Error('close failed'));
  await expect(f.start()).rejects.toBe(failure);
  expect(f.session.remoteKey.mock.calls.map(([key, down]) => [key, down])).toEqual([
    [25, true],
    [25, false],
  ]);
  expect(f.session.remoteRelease).toHaveBeenCalledOnce();
  expect(f.capture.finish.mock.calls).toEqual([[12, true]]);
});

test('a failed key-up releases remote keys before cancelling capture', async () => {
  const f = fixture();
  const failure = new Error('key-up failed');
  f.session.remoteKey.mockResolvedValueOnce(undefined).mockRejectedValueOnce(failure);
  await expect(f.start()).rejects.toBe(failure);
  expect(f.calls).toEqual(['wait 180', 'wait 150', 'release remote keys', 'cancel capture 12']);
});

test('a failed finish already consumed the capture handle', async () => {
  const f = fixture();
  const failure = new Error('capture timed out');
  f.capture.finish.mockRejectedValueOnce(failure);
  await expect(f.start()).rejects.toBe(failure);
  expect(f.capture.finish.mock.calls).toEqual([[12, false]]);
});

test('abort during finish suppresses the take without closing capture twice', async () => {
  const f = fixture();
  const finishing = deferred<void>();
  const finished = deferred<ArrayBuffer>();
  f.capture.finish.mockImplementation(() => {
    finishing.resolve();
    return finished.promise;
  });
  const controller = new AbortController();
  const result = expect(f.start(controller.signal)).rejects.toThrow(/stopped by operator/);
  await finishing.promise;
  controller.abort(new Error('stopped by operator'));
  finished.resolve(f.pcm);
  await result;
  expect(f.capture.finish.mock.calls).toEqual([[12, false]]);
});
