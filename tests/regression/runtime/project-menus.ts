import { type RuntimeEvent } from '@digi/dk-session';
import type { StackView } from '@digi/test-support';
import { REDRAW, SETTLE, pickSine, viewChange, type Rt } from './panel-waits.ts';
import { bounded } from './guest-access.ts';
import { panelTurn } from './panel-ops.ts';
import { ProjectLog, forSlot } from './project-log.ts';

/**
 * Options of the project flows. `events`: with the project service loaded, the flow waits on its event (PROJECT_SAVED, PROJECT_LOADED) instead of a fixed time. `from`: the slot of the
 * current project (default 0): SAVE PROJECT AS and LOAD PROJECT open with the cursor on it (on the first slot when there is none); MANAGE PROJECTS always opens on the first slot. Slots are the
 * firmware's numbers (0 to 127, the events' slot): the list shows slot 0 as 001.
 */
export interface ProjectFlow {
  events?: ProjectLog;
  from?: number;
}

/**
 * The stock save and load dialogs stay up after the service's event (it is logged at the end of the firmware's work, before the dialog closes), and a dialog may close through an
 * intermediate view (progress, then done). `open` is the view stack taken before the key that opened the dialog: the dialog is closed once the stack is no deeper than `open`, so an
 * intermediate view (deeper) does not end the wait.
 */
const dialogCloses = (rt: Rt, open: StackView[], what: string): Promise<void> =>
  rt.ui.wait({
    view: (now) => now.length <= open.length,
    withinMs: 10_000,
    what: `the ${what} dialog closes (view stack back to ${open.length} views or fewer)`,
  });

/** The end of a rename, paste or clear: no event exists and the dialog's view is not known to leave the stack, so the firmware gets emulated time (measured at about 2 s). */
const DIALOG_MS = 2000;

/** Move the list cursor from slot `from` to slot `to` with UP and DOWN (the lists do not wrap). */
async function slotCursor(rt: Rt, from: number, to: number): Promise<void> {
  for (let i = 0; i < Math.abs(to - from); i++) {
    await rt.ui.tap(to > from ? 'DOWN' : 'UP', { until: { drained: true } });
    await rt.ui.wait({ ms: 80, why: REDRAW });
  }
}

/**
 * SETTINGS, PROJECT, then item `item` of it (0 LOAD PROJECT, 1 SAVE PROJECT AS, 2 MANAGE PROJECTS) opened. The PROJECT menu keeps its cursor between visits and does not wrap, so
 * two UP presses first put it on LOAD PROJECT.
 */
async function openProjectItem(rt: Rt, item: number): Promise<void> {
  await rt.ui.tap('SETTINGS', { until: viewChange('SETTINGS list') });
  await rt.ui.tap('YES', { until: viewChange('PROJECT menu') }); // PROJECT
  for (let i = 0; i < 2; i++) await rt.ui.tap('UP', { until: { ms: 200, why: REDRAW } });
  for (let i = 0; i < item; i++) await rt.ui.tap('DOWN', { until: { ms: 200, why: REDRAW } });
  await rt.ui.tap('YES', { until: viewChange('project item list') });
}

/**
 * Leave a project list for the main screen: NO five times. Three reach the main screen from a list (list, PROJECT, SETTINGS); a message still shown after a paste takes one more;
 * a NO on the main screen does nothing, so the extra presses are safe.
 */
async function leaveMenus(rt: Rt): Promise<void> {
  for (let i = 0; i < 5; i++) await rt.ui.tap('NO', { until: { ms: 300, why: REDRAW } });
}

/**
 * In MANAGE PROJECTS (which always opens on the first slot, whatever the current project): open the command panel of `slot` (RIGHT) and take command `index` (0 CLEAR, 1 DELETE,
 * 2 RENAME, 3 LOAD FROM, 4 SAVE TO, 5 TOGGLE lock, 6 PURGE ALL). The panel stays open after a command; `closeManage` closes it (LEFT) and leaves the menus.
 */
async function manage(rt: Rt, slot: number, index: number): Promise<void> {
  await openProjectItem(rt, 2);
  await slotCursor(rt, 0, slot);
  await rt.ui.tap('RIGHT', { until: { ms: 500, why: REDRAW } });
  for (let i = 0; i < index; i++) await rt.ui.tap('DOWN', { until: { ms: 200, why: REDRAW } });
  await rt.ui.tap('YES', { until: { ms: 500, why: REDRAW } });
}

async function closeManage(rt: Rt): Promise<void> {
  await rt.ui.tap('LEFT', { until: { ms: 300, why: REDRAW } });
  await leaveMenus(rt);
}

/**
 * Save the current project through FUNC+SETTINGS. A project that has no slot yet gets the slot list (cursor on 001), YES opens the name editor and YES saves; a project with a slot
 * gets "SAVE ALL PATTERNS AND PROJ SETTINGS? Y/N", YES saves and the second YES lands on the main screen, where it does nothing. `from` is the slot the save goes to (default 0).
 * With `events` the end is PROJECT_SAVED of that slot (the event is returned); without, a fixed wait.
 */
export async function savePanelProject(
  rt: Rt,
  { events, from = 0 }: ProjectFlow = {},
): Promise<RuntimeEvent | undefined> {
  const since = await events?.mark();
  const open = await rt.ui.stack(); // the stack the dialog returns to (viewlog: the save dialog is not deeper than the menu it was opened from, so a stack taken after the menu keys ends the wait early)
  await rt.ui.tap('SETTINGS', { until: viewChange('SETTINGS list'), held: 'FUNC' });
  await rt.ui.tap('YES', { until: viewChange('slot list or confirmation') }); // the slot (opens the name editor), or the confirmation (saves)
  await rt.ui.tap('YES', { until: { drained: true } }); // the name editor: save; or nothing on the main screen
  if (events) {
    const saved = await events.until('PROJECT_SAVED', forSlot(from), { since, what: `PROJECT_SAVED slot ${from}` });
    await dialogCloses(rt, open, 'save');
    return saved;
  }
  // No event without the project service; no state shows the end of the write: the card overlay of a repeated save may be byte-equal, and the firmware has no save-done word. Measure before shortening.
  await rt.ui.wait({ ms: 3500, why: SETTLE });
  return undefined;
}

/** Load slot 001 through SETTINGS; with `health` (default) check the session has no fault afterwards. With `events` the end is PROJECT_LOADED of slot 1. */
export async function loadPanelProject(
  rt: Rt,
  { health = true, events }: { health?: boolean } & ProjectFlow = {},
): Promise<RuntimeEvent | undefined> {
  const { session } = rt;
  const since = await events?.mark();
  const open = await rt.ui.stack(); // the stack the dialog returns to
  await rt.ui.tap('SETTINGS', { until: viewChange('SETTINGS list') });
  for (let i = 0; i < 3; i++) await rt.ui.tap('YES', { until: viewChange('next settings view') });
  await rt.ui.tap('YES', { until: { drained: true } });
  // No firmware word or runtime event marks the end of `loadProjectFromMmc` (only the popup text); callers read the loaded state afterwards. Measure before shortening.
  let loaded: RuntimeEvent | undefined;
  if (events) {
    loaded = await events.until('PROJECT_LOADED', forSlot(1), { since, what: 'PROJECT_LOADED slot 1' });
    await dialogCloses(rt, open, 'load');
  } else await rt.ui.wait({ ms: 6000, why: SETTLE });
  if (health) await bounded(() => session.expectNoFault('project loaded'));
  return loaded;
}

// The flows below follow the stock menus as seen on screen (the same on both devices): SETTINGS > PROJECT holds LOAD PROJECT, SAVE PROJECT AS, MANAGE
// PROJECTS. SAVE PROJECT AS and MANAGE PROJECTS list all 128 slots; LOAD PROJECT lists the saved projects only, then CREATE NEW. A slot number is the firmware's (0 to 127),
// as in the log events; the list shows slot 0 as 001.

/**
 * SAVE PROJECT AS slot `slot`: the slot, YES (the name editor with the project's name), YES. With `events` the end is PROJECT_SAVED of the slot. The flow ends on the main screen
 * after the save returns to it.
 */
export async function saveProjectAs(
  rt: Rt,
  slot: number,
  { events, from = 0 }: ProjectFlow = {},
): Promise<RuntimeEvent | undefined> {
  const since = await events?.mark();
  await openProjectItem(rt, 1);
  await slotCursor(rt, from, slot);
  await rt.ui.tap('YES', { until: { ms: 500, why: REDRAW } }); // the slot: opens the name editor (the tap leaves the view stack unchanged, viewlog)
  await rt.ui.tap('YES', { until: { drained: true } }); // the name editor: save (the save returns to the PROJECT menu)
  let saved: RuntimeEvent | undefined;
  if (events) {
    saved = await events.until('PROJECT_SAVED', forSlot(slot), { since, what: `PROJECT_SAVED slot ${slot}` });
    await rt.ui.wait({ ms: DIALOG_MS, why: SETTLE }); // the dialog is closed inside the PROJECT menu: its depth is not shown to differ from the open menu
  } else await rt.ui.wait({ ms: 3500, why: SETTLE });
  await leaveMenus(rt);
  return saved;
}

/**
 * LOAD PROJECT slot `slot`. The list holds the saved projects in slot order (`saved`), the cursor starts on the current one (`from`), and YES loads at once (no confirmation when
 * nothing is unsaved). With `events` the end is PROJECT_LOADED of the slot.
 */
export async function loadProject(
  rt: Rt,
  slot: number,
  { events, from = 0, saved }: ProjectFlow & { saved: readonly number[] },
): Promise<RuntimeEvent | undefined> {
  const rows = [...saved].sort((a, b) => a - b);
  const at = rows.indexOf(from);
  const to = rows.indexOf(slot);
  if (at < 0 || to < 0)
    throw new Error(`loadProject: slots ${from} and ${slot} must be in the saved list ${rows.join(',')}`);
  const since = await events?.mark();
  await openProjectItem(rt, 0);
  await slotCursor(rt, at, to);
  await rt.ui.tap('YES', { until: { drained: true } }); // the project: loads
  let loaded: RuntimeEvent | undefined;
  if (events) {
    loaded = await events.until('PROJECT_LOADED', forSlot(slot), { since, what: `PROJECT_LOADED slot ${slot}` });
    await rt.ui.wait({ ms: DIALOG_MS, why: SETTLE }); // as in saveProjectAs: no view change shown
  } else await rt.ui.wait({ ms: 6000, why: SETTLE });
  await leaveMenus(rt);
  return loaded;
}

/**
 * RENAME of the project in slot `slot`: MANAGE PROJECTS, the slot, RIGHT, RENAME, the PROJECT NAME editor, SETTINGS for a random name, YES. The test reads the new name from the
 * firmware or the store after the next save (the store follows the save, not the rename).
 */
export async function renameProject(rt: Rt, slot: number): Promise<void> {
  await manage(rt, slot, 2);
  await rt.ui.tap('SETTINGS', { until: { ms: 300, why: REDRAW } }); // a random name
  await rt.ui.tap('YES', { until: { drained: true } });
  await rt.ui.wait({ ms: DIALOG_MS, why: SETTLE }); // the rename writes the slot header
  await closeManage(rt);
}

/**
 * COPY of slot `source` and PASTE to slot `to` in MANAGE PROJECTS: FUNC+RECORD on the source ("COPY PROJECT"), FUNC+STOP on the destination, YES to "Replace ... CONFIRM Y/N".
 */
export async function copyPasteProject(rt: Rt, source: number, to: number): Promise<void> {
  await openProjectItem(rt, 2);
  await slotCursor(rt, 0, source);
  await rt.ui.tap('RECORD', { until: { ms: 500, why: REDRAW }, held: 'FUNC' });
  await slotCursor(rt, source, to);
  await rt.ui.tap('STOP', { until: { ms: 500, why: REDRAW }, held: 'FUNC' });
  await rt.ui.tap('YES', { until: { drained: true } }); // Replace ... CONFIRM Y/N
  await rt.ui.wait({ ms: DIALOG_MS, why: SETTLE }); // the paste runs with a progress dialog that takes the keys
  await leaveMenus(rt);
}

/** CLEAR of slot `slot`: MANAGE PROJECTS, the slot, RIGHT, CLEAR, YES to "CLEAR '<name>'? Y/N". */
export async function clearProject(rt: Rt, slot: number): Promise<void> {
  await manage(rt, slot, 0);
  await rt.ui.tap('YES', { until: { drained: true } }); // the confirmation
  await rt.ui.wait({ ms: DIALOG_MS, why: SETTLE }); // the clear writes the card with a progress dialog
  await closeManage(rt);
}

/** Choose each of the first `positions` entries of the machine list on the selected track and turn the encoders of its page. */
export async function sweepMachineList(rt: Rt, positions: number): Promise<void> {
  const { session } = rt;
  const key = session.options.device === 'dt2' ? 'SRC' : 'SYN';
  for (let k = 0; k < positions; k++) {
    await pickSine(rt, k, positions + 2);
    await rt.ui.tap(key, { until: { ms: 200, why: REDRAW } });
    for (const [enc, by] of [
      ['ENC A', 5],
      ['ENC B', -3],
      ['ENC C', 4],
    ] as const)
      await panelTurn(rt, enc, by, 80);
  }
}
