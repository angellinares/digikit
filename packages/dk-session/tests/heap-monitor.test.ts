import {
  heapSample,
  HeapMonitorUnsupported,
  parseHeapMonitorState,
  runtimeEvent,
  withHeapMonitor,
} from '@digi/dk-session';
import { LOG_KIND } from '@digi/dk-session/gen_proto';
import { expect, test, vi } from 'vitest';

const heapEvent = (flags: number, free: number, largest: number) =>
  runtimeEvent({ seq: 1, time: 0, kind: LOG_KIND.HEAP_CHANGED, flags: 4, args: [flags, free, largest, 0, 0] });

test('a heap event decodes to a sample with its flags', () => {
  expect(heapSample(heapEvent(0, 3_000_000, 1_000_000))).toEqual({
    free: 3_000_000,
    largest: 1_000_000,
    cut: false,
    bad: false,
  });
  expect(heapSample(heapEvent(3, 0xffffffff, 4))).toMatchObject({ free: 0xffffffff, cut: true, bad: true });
  expect(heapEvent(1, 5, 4).fields).toMatchObject({ cut: true, bad: false, free: 5, largest: 4 });
  const other = runtimeEvent({ seq: 2, time: 0, kind: LOG_KIND.VIEW_CHANGED, flags: 4, args: [0, 0, 0, 0, 0] });
  expect(heapSample(other)).toBeNull();
});

test('the LOGCFG reply is one byte, 0 or 1', () => {
  expect(parseHeapMonitorState(Uint8Array.of(1))).toBe(true);
  expect(parseHeapMonitorState(Uint8Array.of(0))).toBe(false);
  expect(() => parseHeapMonitorState(Uint8Array.of(2))).toThrow('malformed');
  expect(() => parseHeapMonitorState(new Uint8Array())).toThrow('malformed');
});

function fake(initial: boolean | null = false, logSink = true) {
  let on = initial;
  const session = {
    info: async () => ({ port: 'profile', log_sink: logSink }),
    heapMonitor: vi.fn(async () => on),
    setHeapMonitor: vi.fn(async (value: boolean) => (on = value)),
  };
  const events = {
    listen: vi.fn(async () => {}),
    until: vi.fn(async () => heapEvent(0, 2048, 1024)),
  };
  return { session, events, state: () => on };
}

test('switches the monitor on, hands over the first sample and switches it back off', async () => {
  const { session, events, state } = fake(false);
  const seen = await withHeapMonitor(session, events, async (first) => {
    expect(state()).toBe(true);
    return first;
  });
  expect(seen).toMatchObject({ free: 2048, largest: 1024 });
  expect(events.listen).toHaveBeenCalledOnce();
  expect(state()).toBe(false);
});

test('a monitor that was already on is restarted for its first sample and left on', async () => {
  const { session, events, state } = fake(true);
  await withHeapMonitor(session, events, async () => {});
  expect(session.setHeapMonitor.mock.calls).toEqual([[false], [true], [true]]);
  expect(state()).toBe(true);
});

test('restores the switch when the scenario fails', async () => {
  const { session, events, state } = fake(false);
  const boom = new Error('scenario failed');
  await expect(withHeapMonitor(session, events, async () => Promise.reject(boom))).rejects.toBe(boom);
  expect(state()).toBe(false);
});

test('an old debug module or a missing one refuses before any change', async () => {
  const old = fake(null);
  await expect(
    withHeapMonitor(old.session, old.events, async () => {}, { target: 'Test profile' }),
  ).rejects.toBeInstanceOf(HeapMonitorUnsupported);
  expect(old.session.setHeapMonitor).not.toHaveBeenCalled();
  const none = fake(false, false);
  await expect(withHeapMonitor(none.session, none.events, async () => {})).rejects.toThrow(
    'digikit/debug is not loaded',
  );
  expect(none.events.listen).not.toHaveBeenCalled();
});
