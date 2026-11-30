import { expect } from 'vitest';
import type { Device } from '@digi/test-support';
import type { TestRuntime } from '@digi/regression/test-runtime.ts';
import { liveArtifacts, record } from '@digi/regression/runtime/artifacts.ts';
import { DEBUG_MODULE } from '@digi/regression/runtime/debug-module.ts';
import { moduleStorePath } from '@digi/regression/runtime/module-artifact.ts';
import { loadCode } from '@digi/regression/runtime/load-states.ts';
import { runtimeTests } from '@digi/regression/runtime/runtime-tests.ts';
import { planSymbol, prepareRuntimePlan } from '@digi/regression/runtime/runtime-plan.ts';
import { word, pollUntil } from '@digi/test-support';
import { withHeapMonitor } from '@digi/dk-session';
import { cliInstall } from '@digi/regression/runtime/transfer-cli.ts';
import { openDigikitMenu } from '@digi/regression/runtime/flows/menu.ts';

/**
 * What only the firmware shows of the menu lifetime (docs/plans/extension-model.md E5b item 1): a module that built a menu object with `dk_ui_menu_new` reloads and unloads live (core/ui detaches
 * the menu when the module unloads, `runtime/platform/ui/src/menu_owners.c`), and its menu opens again after the reload. Everything else is a unit test: the detach rules (`dkui-host`
 * `menu_owners.rs`), the count by module record (`spans_tests.rs`), the order of the refusals (`reload.rs` `the_refusals_come_in_the_documented_order`) and the second read before the teardown
 * (`a_menu_built_during_the_drain_gives_the_old_module_back`).
 *
 * The fixture `test/entry-demo` owns a menu: its `menu` function (the module's SETTINGS... page) builds a submenu object with `dk_ui_menu_new` and its own fill function. Such a menu is no hold
 * (the count `DKRT_MENU_OBJS` stays 0 once the page is left); only an open settings page holds its module:
 * - while the page of the module is open, `RELOAD` is refused with `E_RELOAD_MENUS`; after the page is left it goes through, also after the module built its menu object;
 * - after the reload the page opens again.
 *
 * The hold of an open settings page of a module that only adds rows (`dkrt_menu_release`): `digikit/debug`'s page only adds rows (`dk_ui_menu_add_toggle`, `dk_ui_menu_add_text`). While its
 * page is open the DIGIKIT menu holds the module (`dkrt_menu_built`), so a reload is refused; after the page is left the hold is given back and the reload goes through. The logic is unit
 * tested (`menu.rs` `an_open_settings_page_holds_its_module_and_leaving_it_gives_the_hold_back`, `spans_tests.rs` `an_open_page_holds_the_module_and_the_release_lets_it_go`); the device step
 * shows the real DIGIKIT menu taking and giving back the hold.
 *
 * Key path (dk:dev screenshots): `openDigikitMenu` (SETTINGS, eight rows down is DIGIKIT), three rows down is MODULES; MODULES lists DEBUG then ENTRY-DEMO; RIGHT opens the row's side
 * panel (UNLOAD or LOAD, SETTINGS..., INFO); one row down is SETTINGS...
 */
const MENU_ID = 'test/entry-demo';
const E_RELOAD_MENUS = loadCode('E_RELOAD_MENUS');
/** The rows of MODULES with `digikit/debug` and `test/entry-demo` selected. */
const DEBUG_ROW = 0;
const MENU_ROW = 1;

const tapOf = (rt: TestRuntime) => (key: string) => rt.ui.tap(key, { until: { drained: true } });

/** What a key's last effect leaves in the firmware: the menu object count the next step reads (`drained` only means the key reached the UART, not that the UI task handled it). */
interface MenuCount {
  objs: number;
  done: (n: number) => boolean;
  what: string;
}
const tapUntilCount = (rt: TestRuntime, key: string, c: MenuCount) =>
  rt.ui.tap(key, { until: { state: () => menuObjects(rt, c.objs), done: c.done, what: c.what, withinMs: 10_000 } });

/** Open the settings page of the module on MODULES row `row` in the DIGIKIT menu; the page stays open. */
async function openModuleSettings(rt: TestRuntime, row: number, built: MenuCount): Promise<void> {
  const tap = tapOf(rt);
  await openDigikitMenu(rt);
  for (let i = 0; i < 3; i++) await tap('DOWN'); // ABOUT, HEALTH, MEMORY, MODULES
  await tap('YES'); // MODULES
  for (let i = 0; i < row; i++) await tap('DOWN');
  await tap('RIGHT'); // the side panel of the row
  await tap('DOWN'); // UNLOAD / LOAD, then SETTINGS...
  await tapUntilCount(rt, 'YES', built); // SETTINGS...: the page is built and opened
}

/** Back out of every menu to the main screen. */
async function leaveMenus(rt: TestRuntime, left: MenuCount): Promise<void> {
  const tap = tapOf(rt);
  for (let i = 0; i < 5; i++) await tap('NO');
  await tapUntilCount(rt, 'NO', left);
}

/** The menu holds the runtime counts for all module records (`DKRT_MENU_OBJS`, one byte per record, 8 records): `test/entry-demo`'s menu objects and an open page's hold. */
async function menuObjects(rt: TestRuntime, symbol: number): Promise<number> {
  let n = 0;
  for (let i = 0; i < 2; i++) {
    const w = await word(rt.session, symbol + 4 * i);
    n += (w >>> 24) + ((w >>> 16) & 0xff) + ((w >>> 8) & 0xff) + (w & 0xff);
  }
  return n;
}

async function expectMenuDetach(rt: TestRuntime): Promise<void> {
  const artifacts = liveArtifacts(rt.session, 'reload-menus');
  const device = rt.session.options.device as Device;
  const path = moduleStorePath(device, MENU_ID);
  await cliInstall(rt.session, MENU_ID, artifacts, 300_000, [DEBUG_MODULE]);
  const objs = planSymbol(await prepareRuntimePlan(rt.session, artifacts, ['DKRT_MENU_OBJS']), 'DKRT_MENU_OBJS');
  const before = (await rt.dk.modules()).map((m) => m.name).sort();
  expect(before, 'the menu module is loaded').toContain(MENU_ID);
  // a rows-only settings page: digikit/debug's page holds its module while open, and gives the hold back when left
  const debugPath = moduleStorePath(device, DEBUG_MODULE);
  expect(await menuObjects(rt, objs), 'no hold before any page is opened').toBe(0);
  await openModuleSettings(rt, DEBUG_ROW, { objs, done: (n) => n === 1, what: 'the DEBUG page holds its module' });
  expect(await menuObjects(rt, objs), 'the open DEBUG settings page holds its module: if this is 0 the key path is misaligned').toBe(1);
  expect(await rt.dk.reloadAndWait(debugPath), 'RELOAD of debug while its settings page is open').toEqual({ result: E_RELOAD_MENUS, unloaded: false });
  await leaveMenus(rt, { objs, done: (n) => n === 0, what: 'leaving the DEBUG page gave the hold back' });
  expect(await menuObjects(rt, objs), 'leaving the page gave the hold back').toBe(0);
  expect(await rt.dk.reloadAndWait(debugPath), 'RELOAD of debug after its settings page was left').toEqual({ result: 0, unloaded: true });
  // no menu object yet (the count is the proof; a reload would also reset it): a reload goes through
  expect(await menuObjects(rt, objs), 'no menu object before the settings page is opened').toBe(0);
  expect(await rt.dk.reloadAndWait(path), 'before the settings page is opened').toEqual({ result: 0, unloaded: true });
  // entry-demo's page builds a menu object of its own (dk_ui_menu_new): core/ui detaches it at the unload, so it is no hold, and the module reloads live
  await openModuleSettings(rt, MENU_ROW, { objs, done: (n) => n === 1, what: 'the entry-demo page holds its module while open' });
  expect(await menuObjects(rt, objs), 'only the open page holds the module, the menu object it built holds nothing: if this is 0 the key path of openModuleSettings is misaligned').toBe(1);
  await leaveMenus(rt, { objs, done: (n) => n === 0, what: 'leaving the entry-demo page gave the hold back' });
  expect(await menuObjects(rt, objs), 'the menu object the module built is no hold after the page was left').toBe(0);
  const counters = (await rt.dk.reloadState()).step;
  expect(await rt.dk.reloadAndWait(path), 'RELOAD after the settings page built a menu object').toEqual({ result: 0, unloaded: true });
  expect((await rt.dk.modules()).map((m) => m.name).sort(), 'the module is loaded again').toEqual(before);
  // the module's menu opens again after the reload: its page is built anew
  await openModuleSettings(rt, MENU_ROW, { objs, done: (n) => n === 1, what: 'the entry-demo page opens again after the reload' });
  await leaveMenus(rt, { objs, done: (n) => n === 0, what: 'leaving the entry-demo page after the reload' });
  expect(await rt.dk.unloadAndWait(path), 'UNLOAD after the module built a menu object').toEqual({ result: 0, unloaded: true });
  record(artifacts, 'menu-detach', { before, step: counters });
}

runtimeTests('UNLOAD and RELOAD are refused with E_RELOAD_MENUS only while a settings page is open: a menu object a module built is detached', expectMenuDetach, { dsp: 'zero' });

/**
 * The firmware fact of the retire (core/ui `menu_unload.c`): the menu a module built is released and freed after the module unloads, so the heap does not shrink with each build and
 * unload. N reload cycles of `test/entry-demo` (its settings page opened each cycle, and a cycle that never opens it) return the free heap to its level before the cycles.
 * The pending list of retired menus is not readable from the host; the wait is on the state it feeds: the free heap sample (the debug module's heap monitor, one fresh sample per
 * switch-on) reaches the baseline once the UI poll has released the queue. The baseline is two equal samples after one warm-up cycle, which takes the lazy one-time allocations (the module
 * record's tombstone, first-use buffers). Equality is exact: the cycles repeat the same allocations and the allocator's free lists hold the same blocks, and a leak of any size
 * (a view, its rows or the shared_ptr block) fails it. An opened menu leaves its tombstone record (one `dk_ui_menu` per retired menu), so those cycles are bounded, not exact; a never-opened one builds no menu and is exact.
 */
const HEAP_CYCLES = 3;
/** One tombstone is a 44-byte `dk_ui_menu` record (`menu.h`); 64 allows the allocator's header and rounding. A leaked view, its rows, panel and shared_ptr block is several times that per cycle. */
const TOMBSTONE_MAX = 64;

async function freeHeap(rt: TestRuntime): Promise<number> {
  let events = await rt.listen();
  const source = {
    listen: async () => {
      events = await rt.listen();
    },
    until: (...args: Parameters<typeof events.until>) => events.until(...args),
  };
  return withHeapMonitor(rt.dk, source, async (sample) => sample.free);
}

/** Poll the free heap until `done`; the last sample comes back. */
const heapUntil = (rt: TestRuntime, done: (free: number) => boolean, message: string) =>
  pollUntil(rt.clock, () => freeHeap(rt), done, { withinMs: 30_000, message });

async function expectMenusFreed(rt: TestRuntime): Promise<void> {
  const artifacts = liveArtifacts(rt.session, 'reload-menus-heap');
  const device = rt.session.options.device as Device;
  const path = moduleStorePath(device, MENU_ID);
  await cliInstall(rt.session, MENU_ID, artifacts, 300_000, [DEBUG_MODULE]);
  const objs = planSymbol(await prepareRuntimePlan(rt.session, artifacts, ['DKRT_MENU_OBJS']), 'DKRT_MENU_OBJS');
  const opened = async () => {
    await openModuleSettings(rt, MENU_ROW, { objs, done: (n) => n === 1, what: 'the entry-demo page is built and open' });
    await leaveMenus(rt, { objs, done: (n) => n === 0, what: 'leaving the entry-demo page' });
    expect(await rt.dk.reloadAndWait(path), 'RELOAD after an opened menu').toEqual({ result: 0, unloaded: true });
  };
  const never = async () => {
    expect(await rt.dk.reloadAndWait(path), 'RELOAD of a never-opened menu').toEqual({ result: 0, unloaded: true });
  };
  await opened(); // warm-up
  let last = -1;
  const baseline = await pollUntil(
    rt.clock,
    async () => {
      const free = await freeHeap(rt);
      const same = free === last;
      last = free;
      return { free, same };
    },
    (v) => v.same,
    { withinMs: 30_000, message: 'the heap after the warm-up cycle holds still (the warm-up retire is drained)' },
  ).then((v) => v.free);
  for (let i = 0; i < HEAP_CYCLES; i++) await opened();
  // each opened cycle leaves the menu record (the tombstone) and nothing else: the view, rows, panel and shared_ptr block are given back
  const budget = HEAP_CYCLES * TOMBSTONE_MAX;
  const afterOpened = await heapUntil(rt, (free) => baseline - free <= budget, `after ${HEAP_CYCLES} opened cycles the heap is down by at most ${budget} (tombstones only)`);
  expect(baseline - afterOpened, 'only the tombstones stay allocated').toBeLessThanOrEqual(budget);
  // a menu never built leaves no record: the heap is exactly where it was
  for (let i = 0; i < HEAP_CYCLES; i++) await never();
  await heapUntil(rt, (free) => free === afterOpened, `after ${HEAP_CYCLES} cycles that never opened the menu the heap equals ${afterOpened}`);
  await rt.session.expectNoFault('menu retire');
}

runtimeTests('the menus a module built are freed: the free heap returns to its level after build and unload cycles', expectMenusFreed, { dsp: 'zero' });
