import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createScenePreparer, PREPARED_TTL } from '../src/shell/about-prep';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function setup() {
  let n = 0;
  const create = vi.fn(() => Promise.resolve({ id: ++n }));
  const destroy = vi.fn();
  return { create, destroy, preparer: createScenePreparer({ create, destroy }) };
}

test('a hover creates the scene once, however often it repeats', () => {
  const { create, preparer } = setup();
  preparer.prepare();
  preparer.prepare();
  vi.advanceTimersByTime(1000);
  preparer.prepare();
  expect(create).toHaveBeenCalledTimes(1);
});

test('opening takes the prepared scene without creating another', async () => {
  const { create, destroy, preparer } = setup();
  preparer.prepare();
  expect(await preparer.take()).toEqual({ id: 1 });
  vi.advanceTimersByTime(PREPARED_TTL * 2);
  expect(create).toHaveBeenCalledTimes(1);
  expect(destroy).not.toHaveBeenCalled();
  expect(await preparer.take()).toBeUndefined();
});

test('with no open the scene is destroyed after the delay', async () => {
  const { destroy, preparer } = setup();
  preparer.prepare();
  await vi.advanceTimersByTimeAsync(PREPARED_TTL - 1);
  expect(destroy).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(destroy).toHaveBeenCalledWith({ id: 1 });
});

test('a later hover restarts the delay, and a new hover after expiry prepares again', async () => {
  const { create, destroy, preparer } = setup();
  preparer.prepare();
  await vi.advanceTimersByTimeAsync(PREPARED_TTL - 100);
  preparer.prepare();
  await vi.advanceTimersByTimeAsync(PREPARED_TTL - 100);
  expect(destroy).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(100);
  expect(destroy).toHaveBeenCalledTimes(1);
  preparer.prepare();
  expect(create).toHaveBeenCalledTimes(2);
});

test('a scene still being created when the delay ends is destroyed once made', async () => {
  let finish: (value: { id: number }) => void = () => {};
  const destroy = vi.fn();
  const preparer = createScenePreparer({
    create: () => new Promise<{ id: number }>((resolve) => (finish = resolve)),
    destroy,
  });
  preparer.prepare();
  await vi.advanceTimersByTimeAsync(PREPARED_TTL);
  finish({ id: 7 });
  await vi.advanceTimersByTimeAsync(0);
  expect(destroy).toHaveBeenCalledWith({ id: 7 });
});

test('opening while the scene is still being created waits for it', async () => {
  let finish: (value: { id: number }) => void = () => {};
  const preparer = createScenePreparer({
    create: () => new Promise<{ id: number }>((resolve) => (finish = resolve)),
    destroy: vi.fn(),
  });
  preparer.prepare();
  const taken = preparer.take();
  finish({ id: 3 });
  expect(await taken).toEqual({ id: 3 });
});

test('a failed creation is forgotten, so the next hover tries again', async () => {
  const create = vi.fn().mockRejectedValueOnce(new Error('no gl')).mockResolvedValue({ id: 2 });
  const preparer = createScenePreparer({ create, destroy: vi.fn() });
  preparer.prepare();
  await vi.advanceTimersByTimeAsync(0);
  expect(await preparer.take()).toBeUndefined();
  preparer.prepare();
  expect(create).toHaveBeenCalledTimes(2);
});
