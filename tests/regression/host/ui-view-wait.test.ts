import { expect, test } from 'vitest';
import type { Clock } from '@digi/dk-session';
import type { Input, StackView } from '@digi/test-support';
import { Ui } from '../runtime/ui.ts';

const view = (n: number): StackView => ({ view: n, vptr: 0x1000 + n, opaque: 0 });

/** A stack that follows a script: each tap pushes the next stack after `lag` polls (reads). */
function rig(script: StackView[][], lag: number) {
  let now = 0;
  const clock: Clock = { now: async () => now, pause: async (ms: number) => void (now += ms) } as unknown as Clock;
  let stack = script[0]!;
  let step = 0;
  let pending = -1;
  const input = {
    tap: async () => void (pending = lag),
    button: async () => {},
    turn: async () => {},
  } as unknown as Input;
  const views = async () => {
    if (pending === 0) stack = script[++step]!;
    if (pending >= 0) pending--;
    return stack;
  };
  const ui = new Ui(
    input,
    clock,
    () => undefined,
    () => {},
    { status: async () => ({}) } as never,
    views,
  );
  return { ui, clock };
}

test('a view wait ends when the stack changes after the input, not before', async () => {
  const { ui, clock } = rig([[view(1)], [view(2), view(1)]], 3);
  await ui.tap('YES' as never, { until: { view: 'changed' } });
  expect(await clock.now()).toBeGreaterThan(0);
});

test('a view wait fails within its bound when the stack never changes', async () => {
  const { ui } = rig([[view(1)], [view(1)]], 0);
  await expect(ui.tap('YES' as never, { until: { view: 'changed', withinMs: 300 } })).rejects.toThrow();
});

test('a view wait takes a predicate over the stack now and before the input', async () => {
  const { ui } = rig([[view(1)], [view(2), view(1)]], 1);
  await ui.tap('SETTINGS' as never, { until: { view: (now, before) => now.length === before.length + 1 } });
});
