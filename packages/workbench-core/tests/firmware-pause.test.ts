// The sender's short pause (packages/workbench-core/src/firmware/pause.ts): a long pause is a timer of its time; a short one yields until the
// clock has passed its end. Both on injected time (fake timers, a stepped clock), never on the wall clock: a real timer can fire up to about
// a millisecond early against performance.now(), and a busy runner stretches every real measurement.
import { afterEach, expect, test, vi } from 'vitest';
import { pause } from '../src/firmware/pause.ts';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test('a long pause resolves when its timer of that time fires, not before', async () => {
  vi.useFakeTimers();
  let done = false;
  const waiting = pause(12).then(() => {
    done = true;
  });
  await vi.advanceTimersByTimeAsync(11);
  expect(done).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await waiting;
  expect(done).toBe(true);
});

test('a short pause yields until the clock reaches its end', async () => {
  let now = 1000;
  // every read of the clock moves it 0.5 ms on: the start read is 1000.5, so the end is 1002.5
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => (now += 0.5));
  await pause(2);
  expect(now).toBe(1002.5);
  // the start read plus one read per yield: 1001, 1001.5, 1002, 1002.5
  expect(clock).toHaveBeenCalledTimes(5);
});
