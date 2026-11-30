import { fmtVersion } from '@digi/dk-session';
import { pollUntil, type StackView } from '@digi/test-support';
import { stackKey } from '../ui.ts';
import { expect } from 'vitest';
import type { TestRuntime } from '../../test-runtime.ts';
import { record } from '../artifacts.ts';
import { packageSymbol, type RuntimePlan } from '../runtime-plan.ts';
import { aboutIsComplete, readAboutRows } from '../runtime-menu.ts';

/** The panel flows of the DIGIKIT menu. Each takes `rt` and uses only `rt.ui` and state reads (docs/plans/test-architecture.md, T2 step 3). */

type Rt = Pick<TestRuntime, 'session' | 'dk' | 'ui' | 'clock'>;

/**
 * `holdMs`: how long a key is held (default 20 ms). `gapMs`: an extra fixed wait after every key, for an input path where `drained` says nothing
 * (remote and probe keys do not pass the daemon's input queue).
 */
export interface MenuOpts {
  holdMs?: number;
  gapMs?: number;
}

const key = async (rt: Rt, k: string, o: MenuOpts): Promise<void> => {
  await rt.ui.tap(k, { until: { drained: true }, holdMs: o.holdMs });
  if (o.gapMs) await rt.ui.wait({ ms: o.gapMs, why: 'this input path has no drained state' });
};

/** A key whose effect has no observable state: the firmware took the input, then the page change settles. */
const settle = async (rt: Rt, k: string, ms: number, why: string, o: MenuOpts): Promise<void> => {
  await key(rt, k, o);
  await rt.ui.wait({ ms, why });
};

/** A key that opens or closes a view: ends when the firmware's view stack changes. */
const viewKey = async (rt: Rt, k: string, what: string, o: MenuOpts): Promise<void> => {
  await rt.ui.tap(k, { until: { view: 'changed', what }, holdMs: o.holdMs }); // the view wait replaces the gap: it reads guest memory, not the input queue
};

/**
 * SETTINGS > DIGIKIT, from any state. `checkpoint` runs after the eighth DOWN (the ninth row) and after the menu opened.
 * NO may find the main screen already (no view change), so it keeps a fixed wait; SETTINGS and YES wait on the view stack; the DOWN moves end when the firmware took the input.
 */
export async function openDigikitMenu(
  rt: Rt,
  o: MenuOpts & { checkpoint?: (name: string) => Promise<void> } = {},
): Promise<void> {
  const { checkpoint } = o;
  await settle(rt, 'NO', 2000, 'the menu page change has no state row', o);
  await viewKey(rt, 'SETTINGS', 'SETTINGS list', o);
  for (let i = 0; i < 8; i++) await key(rt, 'DOWN', o);
  if (checkpoint) {
    await rt.ui.wait({ ms: 300, why: 'the cursor redraw before a frame checkpoint' });
    await checkpoint('settings-ninth-row');
  }
  await viewKey(rt, 'YES', 'DIGIKIT page', o);
  await checkpoint?.('digikit-main');
}

/** The ABOUT rows once the page is complete (`fill_about` ends on RAM KEPT); [] while the buffer is empty or half filled. */
async function aboutNow(rt: Rt, plan: RuntimePlan): Promise<string[]> {
  const count = await rt.session.client.memPeek(await packageSymbol(rt.session, plan, 'MENU_ABOUT_N'));
  if (count === null || count < 1 || count > 24) return [];
  return readAboutRows(rt.session, plan);
}

/** YES on the first row (ABOUT), ending on the complete ABOUT rows. */
async function pressAbout(rt: Rt, plan: RuntimePlan, o: MenuOpts): Promise<string[]> {
  await key(rt, 'YES', o);
  return pollUntil(rt.clock, () => aboutNow(rt, plan), aboutIsComplete, {
    withinMs: 10_000,
    message: 'ABOUT page is complete',
    intervalMs: 50,
  });
}

/** The ABOUT page of the DIGIKIT menu, opened through the panel (a session that runs freely or one that steps). */
export async function openAbout(rt: Rt, plan: RuntimePlan, o: MenuOpts = {}): Promise<string[]> {
  await openDigikitMenu(rt, o);
  return pressAbout(rt, plan, o);
}

/** ABOUT must describe the live runtime: the first open starts from an empty buffer and ends on the runtime row, BOOT and RAM KEPT. */
export async function openRuntimeAbout(
  rt: Rt,
  plan: RuntimePlan,
  artifacts: string,
  o: MenuOpts = {},
): Promise<string[]> {
  let initialCount: number | null | undefined;
  let rows: string[] = [];
  let runtimeRow: string | undefined;
  let failed = true;
  try {
    initialCount = await rt.session.client.memPeek(await packageSymbol(rt.session, plan, 'MENU_ABOUT_N'));
    expect(initialCount, 'ABOUT buffer is empty before its first open').toBe(0);
    runtimeRow = `RUNTIME ${fmtVersion((await rt.dk.info()).runtime)}`;
    rows = await pressAbout(rt, plan, o);
    expect(rows, 'ABOUT describes the live runtime').toContain(runtimeRow);
    failed = false;
    return rows;
  } finally {
    record(artifacts, 'about-before-open', {
      initialCount: initialCount ?? null,
      runtimeRow: runtimeRow ?? null,
      rows,
      expired: failed,
    });
  }
}

/**
 * ABOUT in safe mode: opening DIGIKIT shows a dialog that names the reason (NO closes it), and the first row is the SAFE notice, so ABOUT is the second.
 * The cursor may rest below the first row after the dialog: go to the top, then to ABOUT.
 */
export async function openSafeAbout(rt: Rt, plan: RuntimePlan, o: MenuOpts = {}): Promise<string[]> {
  // The SETTINGS list is on top of the stack at the ninth-row checkpoint, just before YES opens DIGIKIT. In safe mode the dialog sits above the menu: the list is then two or more
  // views down (or gone with the menu replacing it and the stack one deeper). NO is only taken then, because on the menu itself it would leave it.
  let list: StackView | undefined;
  await openDigikitMenu(rt, {
    ...o,
    checkpoint: async (name) => {
      if (name === 'settings-ninth-row') list = (await rt.ui.stack())[0];
    },
  });
  const now = await rt.ui.stack();
  const at = list ? now.findIndex((v) => stackKey([v]) === stackKey([list!])) : -1;
  const dialogUp = at >= 2 || (at < 0 && now.length > 1);
  if (dialogUp) await viewKey(rt, 'NO', 'safe-mode dialog closes', o);
  for (let i = 0; i < 3; i++) await key(rt, 'UP', o);
  await key(rt, 'DOWN', o);
  return pressAbout(rt, plan, o);
}
