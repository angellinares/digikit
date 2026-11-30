// The stock project menus (SETTINGS > PROJECT) driven over `digikit/remote` keys and checked closed-loop on what `digikit/debug` shows over USB
// (finding 168): the top view after each key, the transport, the current slot and the slot table by PEEK, and the runtime event that ends each flow.
// The key codes come from the device file (`[input.keys]`), the addresses from its `[project_flow]`.
// Menu layout: SETTINGS > PROJECT has three rows, LOAD PROJECT, SAVE PROJECT AS and MANAGE PROJECTS (never entered). LOAD PROJECT lists the occupied slots in slot order, then the
// "--- CREATE NEW" row (id -1); SAVE PROJECT AS lists all slots. The lists open on the current slot's row and do not wrap: a row is selected by its id (the slot index, item+4), closed-loop,
// wherever the cursor starts. MANAGE PROJECTS shares the SAVE AS view class and kind byte and differs by its zero callback word: a list that reads as MANAGE stops the flow.
// SETTINGS and the PROJECT submenu are Menus whose rows and selected row are read by PEEK (`menu-reader.ts`): `MenuNavigator` moves to the row labelled PROJECT (the digikit entry
// sits among the stock rows) and to the submenu row, checking after every key.
// Every flow starts by returning to the main screen. A confirm dialog on LOAD or CREATE NEW is never answered unless the caller passes a `ConfirmPolicy` that accepts the current
// project (`discardIf`: the project the run created, or the test's scratch project): "SAVE '<name>' BEFORE LOADING?" is answered NO, which opens "ANY CHANGES WILL BE LOST. PROCEED WITH
// LOADING?", answered YES (that one also appears alone when the target is the current slot of a dirty project); the screen after each answer is read, and an unexpected dialog stops the flow.
// "OVERWRITE '<name>'?" (SAVE AS onto an occupied slot) is answered YES only when the policy owns that project (`overwriteIf`). Any other dialog (SAVE ALL PATTERNS outside SAVE PROJECT,
// MANAGE's) presses nothing: the flow fails, naming the operation, so the user resolves it on the device. NO is otherwise only sent where it means cancel, or to close a popup.
// Progress windows (WAIT, LOADING, INITIALIZING PROJECT, SAVING) are waited out on the view observer. A result popup (PopupWindow) is read by PEEK (its line vector, `[project_flow] popup_text`)
// and closed with NO: LOAD OK, SAVE OK and SUCCESS end the flow (the runtime event is preferred when it follows; with `acceptPopupOk` a flow also ends on the popup text alone, returning no event),
// any other text (LOAD ERROR, SAVE ERROR, ERROR, WRITE PROTECTED) is a refusal (`ProjectRefusedError`, its `reason` the text): the project service sends no event on a failed load. Every popup and dialog text read is passed to `onScreen`.
// Nothing is pressed again after a missing event.
import {
  PollTimeout,
  RuntimeEvents,
  poll,
  waitClock,
  type Clock,
  type DkSession,
  type RuntimeEvent,
} from '@digi/dk-session';
import type { ProjectFlowFacts, WorkbenchRecord as DeviceRecord } from '../data/workbench-devices';
import { MenuNavigator } from './menu-navigator.ts';
import { menuReaderFor, type MenuReader } from './menu-reader.ts';
import { DISCARD_NEW, type ConfirmPolicy } from './confirm-policy.ts';
import { projectStateFor, type ProjectState, type SlotEntry } from './project-state.ts';

const KEY_NAMES = ['FUNC', 'SETTINGS', 'YES', 'NO', 'UP', 'DOWN', 'STOP', 'AMP', 'FX'] as const;
export type PanelKeys = Record<(typeof KEY_NAMES)[number], number>;

/** The keys the project flows press, from the device's `[input.keys]`. */
export function panelKeys(device: Pick<DeviceRecord, 'id' | 'inputKeys'>): PanelKeys {
  const keys: Partial<PanelKeys> = {};
  for (const name of KEY_NAMES) {
    const code = device.inputKeys?.[name];
    if (code === undefined) throw new Error(`The ${device.id} device file has no [input.keys] ${name}.`);
    keys[name] = code;
  }
  return keys as PanelKeys;
}

export interface ProjectPanelDeps {
  session: Pick<DkSession, 'remoteKey'>;
  /** Listening (`listen()` done) on the same session. */
  events: Pick<RuntimeEvents, 'until' | 'tryUntil'>;
  /** Emulated time on the emulator, wall time on hardware. */
  clock: Clock;
  keys: PanelKeys;
  state: ProjectState;
  views: ProjectFlowFacts['views'];
  /** The rows and selected row of the menu on top. */
  menu: MenuReader;
  /** Rows of the PROJECT submenu (`[project_flow] project_menu_items`). */
  projectMenuItems: number;
  /** Rows of the slot table (`[project_flow] slot_table` count). */
  slotCount: number;
  signal?: AbortSignal;
  /** A flow may end on a success popup (LOAD OK, SAVE OK, SUCCESS) when no runtime event follows: it then returns no event (the caller verifies by the slot byte and table). */
  acceptPopupOk?: boolean;
  /** Called with the text of every popup and confirm dialog the panel reads. */
  onScreen?: (kind: 'popup' | 'dialog', text: string) => void;
}

const HOLD_MS = 40;
const SETTLE_MS = 400;
const CURSOR_MS = 60;
/** Settle after a press in the PROJECT submenu, whose cursor animates. */
const MENU_MS = 300;
const EVENT_MS = 30_000;
const VIEW_MS = 4000;
/** How long a load that was started just before is waited for. */
const LATE_LOAD_MS = 2000;
/** Slices of an event wait, between which the top view is checked for a dialog nobody expected. */
const SLICE_MS = 500;
/** NO presses that leave any menu depth (the deepest is SETTINGS > PROJECT > list > editor). */
const BACK_PRESSES = 8;

/** A confirm dialog that a flow may answer: its text (both lines, joined by a space) and the key. */
interface ConfirmAnswer {
  text: RegExp;
  key: 'YES' | 'NO';
}

/** C1 "SAVE '<name>' BEFORE LOADING? Y/N" (a project without a name: "SAVE ACTIVE PROJECT"). */
const SAVE_BEFORE_LOADING = /^SAVE (?:'.*'|ACTIVE PROJECT) BEFORE LOADING/;
/** C2 "ANY CHANGES WILL BE LOST. PROCEED WITH LOADING? Y/N". */
const CHANGES_LOST = /^ANY CHANGES WILL BE LOST/;
/** C3 "OVERWRITE '<name>'? Y/N". */
const OVERWRITE = /^OVERWRITE '/;
/** The result popups that mean the operation worked: LOAD OK, SAVE OK, SUCCESS (CREATE NEW) and DONE (SAVE PROJECT). */
const POPUP_OK = /^(?:LOAD OK|SAVE OK|SUCCESS|DONE)$/;

/** The end of a flow that needs a slot of it: the runtime event, or none after an accepted success popup. */
export function endEvent(event: RuntimeEvent | undefined): RuntimeEvent {
  if (!event) throw new Error('The flow ended on a success popup and no runtime event.');
  return event;
}

/** C4, the confirm of SAVE PROJECT. */
const SAVE_CONFIRM = /^SAVE ALL PATTERNS/;

/**
 * The confirms of a load over a project the policy lets go: save-before-loading is declined (YES would open SAVE AS), which opens the loss confirm (`next`), and that is accepted.
 * The loss confirm alone (a load of the current slot over a dirty project) is the second entry.
 */
const DISCARD_ANSWERS: (ConfirmAnswer & { next?: RegExp })[] = [
  { text: SAVE_BEFORE_LOADING, key: 'NO', next: CHANGES_LOST },
  { text: CHANGES_LOST, key: 'YES' },
];

/** The slot that a project event carries; an event without one is not read as slot 0. */
export function slotOf(event: RuntimeEvent): number {
  const raw: unknown = event.args[0];
  const value = typeof raw === 'string' && raw.trim() === '' ? NaN : Number(raw);
  if (raw === undefined || raw === null || !Number.isFinite(value)) throw new Error(`${event.kind} carries no slot.`);
  return value | 0;
}

/** A project as the user knows it: both its slot and its name, since two projects may share a name. */
export const projectLabel = (slot: number, name?: string) =>
  `slot ${slot + 1}${name === undefined ? '' : ` '${name}'`}`;

const hex = (value: number) => '0x' + (value >>> 0).toString(16);

/** SAVE AS reported another slot than the one chosen: the project now sits in `slot` (0-based). */
export class SavedElsewhereError extends Error {
  readonly slot: number;
  constructor(slot: number, intended: number) {
    super(`The project was saved in slot ${slot + 1}, not ${intended + 1}.`);
    this.slot = slot;
  }
}

/** The firmware refused a project flow: it showed a result popup (LOAD ERROR, WRITE PROTECTED, ...) and sent no event. `reason` is the popup text. */
export class ProjectRefusedError extends Error {
  readonly reason: string;
  constructor(what: string, kind: string, reason: string) {
    super(`${what}: the device refused (result popup ${JSON.stringify(reason)}, no ${kind}). It was closed with NO.`);
    this.reason = reason;
  }
}

/** A result popup that reports success (LOAD OK, SAVE OK, SUCCESS) closed with no runtime event after it, and the caller did not accept the popup alone. Not a refusal: the device said OK. */
export class ProjectEventMissingError extends Error {
  readonly popup: string;
  constructor(what: string, kind: string, popup: string) {
    super(`${what}: OK popup ${JSON.stringify(popup)} without ${kind}. It was closed with NO.`);
    this.popup = popup;
  }
}

/** A result popup was open but its text could not be read, so neither a refusal nor an OK can be told. `cause` is the read error text. */
export class ProjectPopupUnreadableError extends Error {
  readonly detail: string;
  constructor(what: string, kind: string, detail: string) {
    super(`${what}: popup unreadable, no ${kind}: ${detail}`);
    this.detail = detail;
  }
}

export interface ProjectSnapshot {
  /** The current project's slot, or -1. */
  current: number;
  slots: SlotEntry[];
}

export class ProjectPanel {
  private readonly deps: ProjectPanelDeps;
  private readonly menus: MenuNavigator;
  /** The project lists: a quicker press, since a list has up to 129 rows. */
  private readonly lists: MenuNavigator;

  constructor(deps: ProjectPanelDeps) {
    this.deps = deps;
    this.menus = new MenuNavigator({
      menu: deps.menu,
      press: (key) => this.tap(deps.keys[key], MENU_MS),
      clock: deps.clock,
    });
    this.lists = new MenuNavigator({
      menu: deps.menu,
      press: (key) => this.tap(deps.keys[key], CURSOR_MS),
      clock: deps.clock,
    });
  }

  /** The same panel with another abort signal (a restore that a cancelled run must still be able to make). */
  withSignal(signal: AbortSignal | undefined): ProjectPanel {
    return new ProjectPanel({ ...this.deps, signal });
  }

  /** True once this panel's abort signal fired (a cancelled restore must not fall back to waiting for the user). */
  get aborted(): boolean {
    return this.deps.signal?.aborted ?? false;
  }

  /** What the device shows now, for a report of a stopped run: the top view and, over a confirm dialog, its text. Presses nothing. */
  async screen(): Promise<string> {
    const { state, views } = this.deps;
    const top = await state.topView();
    if (top === views.confirm) return `confirm dialog ${await this.dialogText()}`;
    if (top === views.popup) return `result popup ${await this.popupText()}`;
    if (this.isProgress(top)) return `progress window ${hex(top)}`;
    return `view ${hex(top)}`;
  }

  /** Releases what the panel armed on the device. Call once, on the panel that was made by `projectPanelFor`. */
  close(): Promise<void> {
    return this.deps.state.close();
  }

  /** The number of project slots the device has. */
  get slotCount(): number {
    return this.deps.slotCount;
  }

  async snapshot(): Promise<ProjectSnapshot> {
    const { state } = this.deps;
    return { current: await state.currentSlot(), slots: await state.occupied() };
  }

  private async tap(code: number, settleMs: number): Promise<void> {
    const { session, clock, signal } = this.deps;
    signal?.throwIfAborted();
    try {
      await session.remoteKey(code, true);
      await waitClock(clock, HOLD_MS, { hangMs: 20_000 });
    } finally {
      await session.remoteKey(code, false);
    }
    await waitClock(clock, settleMs, { hangMs: 20_000 });
  }

  /** Forget events from before the next flow, so a stale one never confirms it. */
  private async drain(): Promise<void> {
    await this.deps.events.tryUntil('PROJECT_LOADED', () => false, { withinMs: 0 });
  }

  private isProgress(view: number): boolean {
    return this.deps.views.progress.includes(view);
  }

  /** The main screen, or the help bubble that lies over it (the view observer reports the bubble as the top view of an idle device). */
  private isMain(view: number): boolean {
    return view === this.deps.views.main || view === this.deps.views.helpBubble;
  }

  /** The text of the popup on top, reported to `onScreen`; a read that fails is reported as such. */
  private async popupText(): Promise<string> {
    let text: string;
    try {
      text = JSON.stringify(await this.deps.state.popupText());
    } catch (error) {
      return `(unreadable: ${error instanceof Error ? error.message : String(error)})`;
    }
    this.deps.onScreen?.('popup', JSON.parse(text));
    return text;
  }

  /** Reads the result popup on top, then closes it with NO. Returns its text (or the reason it could not be read). */
  private async closePopup(): Promise<string> {
    const { state, clock, keys, views } = this.deps;
    const shown = await this.popupText();
    await this.tap(keys.NO, SETTLE_MS);
    await poll(
      clock,
      () => state.topView(),
      (view) => view !== views.popup,
      { withinMs: VIEW_MS, message: 'The popup stayed open after NO', retry: false },
    );
    return shown.startsWith('(unreadable') ? shown : (JSON.parse(shown) as string);
  }

  /** Waits until no progress view is on top (a load or save in flight). */
  private async settle(): Promise<void> {
    const { state, clock } = this.deps;
    await poll(
      clock,
      () => state.topView(),
      (view) => !this.isProgress(view),
      {
        withinMs: EVENT_MS,
        message: 'The progress view did not close',
      },
    );
  }

  /** The text of the confirm dialog on top, for an error (a read that fails is reported as such). */
  private async dialogText(): Promise<string> {
    try {
      const text = await this.deps.state.confirmText();
      this.deps.onScreen?.('dialog', text);
      return JSON.stringify(text);
    } catch (error) {
      return `(unreadable: ${error instanceof Error ? error.message : String(error)})`;
    }
  }

  /**
   * The key that `policy` allows for the confirm dialog on top, or undefined (nothing may be pressed). The text must be one of the discard questions and the
   * current project, read now (slot byte and its name in the slot table), must be one the policy lets go.
   */
  private async policyAnswer(policy: ConfirmPolicy | undefined, text: string) {
    if (!policy) return undefined;
    const { state } = this.deps;
    const answer = DISCARD_ANSWERS.find((candidate) => candidate.text.test(text));
    if (!answer) return undefined;
    const slot = await state.currentSlot();
    const name = (await state.occupied()).find((entry) => entry.slot === slot)?.name;
    return policy.discardIf({ slot, name }) ? answer : undefined;
  }

  /**
   * Answers the discard confirm on top as `policy` allows, or stops (`asking`) with no key pressed. Then reads the next screen: the dialog must have closed or changed; after NO on
   * "save before loading" a dialog that is still up must be the loss confirm, never another question.
   */
  private async answerDiscard(policy: ConfirmPolicy | undefined, what: string): Promise<void> {
    const { state, clock, keys, views } = this.deps;
    const before = await state.confirmText();
    this.deps.onScreen?.('dialog', before);
    const answer = await this.policyAnswer(policy, before);
    if (!answer) return await this.asking(what);
    await this.tap(keys[answer.key], SETTLE_MS);
    let screen: { top: number; text: string };
    try {
      screen = await poll(
        clock,
        async () => {
          const top = await state.topView();
          return { top, text: top === views.confirm ? await state.confirmText() : '' };
        },
        (now) => now.top !== views.confirm || now.text !== before,
        { withinMs: VIEW_MS, message: 'The confirm dialog did not change', retry: false },
      );
    } catch (error) {
      if (!(error instanceof PollTimeout)) throw error;
      throw new Error(`${what}: the confirm ${JSON.stringify(before)} stayed open after ${answer.key}.`);
    }
    if (answer.next && screen.top === views.confirm && !answer.next.test(screen.text))
      throw new Error(
        `${what}: after ${answer.key} on ${JSON.stringify(before)} the device asks ${JSON.stringify(screen.text)}, not the expected ${answer.next}. Nothing more was pressed.`,
      );
  }

  /** A confirm dialog nobody may answer for the user: no key is pressed, and the flow stops with the text the device shows. */
  private async asking(what: string, extra = ''): Promise<never> {
    throw new Error(
      `The device is asking: ${what}${extra} — it reads ${await this.dialogText()} — resolve it on the device.`,
    );
  }

  /** A confirm dialog where NO is defined as cancel (SAVE AS onto an occupied slot): answered NO, and the flow stops. */
  private async cancelConfirm(what: string): Promise<never> {
    const { state, clock, keys, views } = this.deps;
    const text = await this.dialogText();
    await this.tap(keys.NO, SETTLE_MS);
    const gone = await poll(
      clock,
      () => state.topView(),
      (view) => view !== views.confirm,
      { withinMs: VIEW_MS, message: 'The confirm dialog stayed open after NO', retry: false },
    ).then(
      () => true,
      () => false,
    );
    throw new Error(
      `${what}: the device asked for a confirmation (the slot is occupied: ${text}). It was answered NO (cancel)${gone ? '' : ', but the dialog is still open'}.`,
    );
  }

  /**
   * Waits for one of the views `accept` after a key; a confirm dialog that is not accepted stops the flow (`onConfirm` `cancel`: NO is sent, it means cancel here;
   * `accept`: it must be the overwrite confirm of a slot the policy lets SAVE AS replace, answered YES, then the view is waited for again, with no second answer).
   * A result popup is closed with NO and reported: with no view of `accept` it is WRITE PROTECTED or an error.
   */
  private async expectView(
    accept: readonly number[],
    what: string,
    { onConfirm = 'stop' as 'stop' | 'cancel' | 'accept' } = {},
  ): Promise<number> {
    const { state, clock, views } = this.deps;
    try {
      const view = await poll(
        clock,
        () => state.topView(),
        (v) => accept.includes(v) || v === views.confirm || v === views.popup,
        {
          withinMs: VIEW_MS,
          message: what,
        },
      );
      if (accept.includes(view)) return view;
      if (view === views.popup) {
        const text = await this.closePopup();
        throw new Error(`${what}: a result popup came up instead: ${JSON.stringify(text)}. It was closed with NO.`);
      }
      if (onConfirm === 'cancel') return await this.cancelConfirm(what);
      if (onConfirm === 'stop') return await this.asking(what);
      if (!OVERWRITE.test(await state.confirmText())) return await this.asking(what, ' (expected "OVERWRITE")');
      await this.tap(this.deps.keys.YES, SETTLE_MS);
      return await this.expectView(accept, what);
    } catch (error) {
      if (!(error instanceof PollTimeout)) throw error;
      throw new Error(
        `${what}: the device shows view ${hex(await state.topView())}, not ${accept.map(hex).join(' or ')}.`,
      );
    }
  }

  /**
   * NO until the main screen is on top: a progress view is waited out first. A confirm dialog is answered only as `policy` allows (the discard questions over a
   * project it lets go, observed again after each key); otherwise the flow stops and names `what`.
   */
  async toMain(what = 'a confirmation is open', policy?: ConfirmPolicy): Promise<void> {
    const { state, clock, keys, views } = this.deps;
    for (let presses = 0; ; presses++) {
      await this.settle();
      const top = await state.topView();
      if (this.isMain(top)) return;
      if (top === views.confirm) {
        await this.answerDiscard(policy, what);
        continue;
      }
      if (top === views.popup) {
        await this.closePopup();
        continue;
      }
      if (presses >= BACK_PRESSES)
        throw new Error(`The main screen did not come back: the device shows view ${hex(top)}.`);
      await this.tap(keys.NO, SETTLE_MS);
      await poll(
        clock,
        () => state.topView(),
        (view) => view !== top,
        { withinMs: 1500, message: 'view', retry: true },
      ).catch(() => {});
    }
  }

  /**
   * Brings the device to rest: main screen (NO only), no progress view, and a short bounded wait in emulated time for a late PROJECT_LOADED. Returns the slot of
   * that load, or undefined when none came.
   */
  async quiesce(policy?: ConfirmPolicy): Promise<number | undefined> {
    await this.drain();
    await this.toMain(undefined, policy);
    const late = await this.deps.events.tryUntil('PROJECT_LOADED', () => true, { withinMs: LATE_LOAD_MS });
    if (!late) return undefined;
    await this.toMain(undefined, policy);
    return slotOf(late);
  }

  /** Both transport words read 0 (stopped). STOP is pressed only while they do not, and the state is read after each press. */
  async ensureStopped(): Promise<void> {
    const { state, keys } = this.deps;
    for (let presses = 0; ; presses++) {
      if (await state.transportStopped()) return;
      if (presses >= 2) throw new Error('The transport is still running after STOP. Stop it on the device.');
      this.deps.signal?.throwIfAborted();
      await this.tap(keys.STOP, SETTLE_MS);
    }
  }

  /** AMP, FX, FX: Track 1's FX page, where encoder A is the send. */
  async openTrackSendPage(): Promise<void> {
    const { keys } = this.deps;
    await this.toMain();
    for (const key of [keys.AMP, keys.FX, keys.FX]) await this.tap(key, 350);
  }

  /**
   * The main screen, then SETTINGS, PROJECT, then item 0 (LOAD PROJECT) or 1 (SAVE PROJECT AS). SETTINGS opens on the row it was left on and carries rows of its own on a
   * patched device, so the row labelled PROJECT is selected by its text; the PROJECT submenu keeps its cursor and does not wrap, and its labels are not stored as text, so
   * its row is selected by position from the read cursor. LOAD, SAVE AS and MANAGE open the same view class, so the list's kind byte and callback word tell them apart before any YES.
   */
  private async openItem(item: 0 | 1): Promise<void> {
    const { keys, views, projectMenuItems, state } = this.deps;
    await this.toMain();
    await this.tap(keys.SETTINGS, SETTLE_MS);
    await this.expectView([views.settings], 'SETTINGS');
    await this.menus.select('SETTINGS', 'PROJECT');
    await this.tap(keys.YES, SETTLE_MS);
    await this.expectView([views.project], 'SETTINGS > PROJECT');
    await this.menus.selectRow('SETTINGS > PROJECT', item, projectMenuItems);
    await this.tap(keys.YES, SETTLE_MS);
    const what = item === 0 ? 'LOAD PROJECT' : 'SAVE PROJECT AS';
    await this.expectView([views.list], what);
    // LOAD, SAVE AS and MANAGE share a view class: the list's kind byte and callback word tell them apart before any YES.
    const kind = await state.listKind();
    if (kind !== (item === 0 ? 'load' : 'saveAs'))
      throw new Error(
        `${what}: the list that opened is a ${{ saveAs: 'SAVE AS', load: 'LOAD', manage: 'MANAGE PROJECTS', other: 'unknown' }[kind]} list. Nothing was pressed in it.`,
      );
  }

  /** The first runtime event of `kind` after the last key. A confirm dialog that opens meanwhile stops the wait with no key pressed; so does a timeout. */
  private async awaitEvent(
    kind: 'PROJECT_LOADED' | 'PROJECT_SAVED',
    what: string,
    { withinMs = EVENT_MS, policy = undefined as ConfirmPolicy | undefined } = {},
  ): Promise<RuntimeEvent | undefined> {
    const { events, state, clock, views, keys, signal } = this.deps;
    const start = await clock.now();
    for (;;) {
      signal?.throwIfAborted();
      const hit = await events.tryUntil(kind, () => true, { withinMs: SLICE_MS });
      if (hit) return hit;
      const top = await state.topView();
      if (top === views.popup) {
        // a result popup: LOAD OK, SAVE OK, SUCCESS (the event follows, or the popup alone ends the flow with `acceptPopupOk`, else ProjectEventMissingError); unreadable text is ProjectPopupUnreadableError; any other text is a refusal
        const text = await this.closePopup();
        const late = await events.tryUntil(kind, () => true, { withinMs: SLICE_MS });
        if (late) return late;
        if (this.deps.acceptPopupOk && POPUP_OK.test(text)) return undefined;
        const unreadable = /^\(unreadable: ([\s\S]*)\)$/.exec(text);
        if (unreadable) throw new ProjectPopupUnreadableError(what, kind, unreadable[1]!);
        if (POPUP_OK.test(text)) throw new ProjectEventMissingError(what, kind, text);
        throw new ProjectRefusedError(what, kind, text);
      }
      if (kind === 'PROJECT_LOADED' && top === views.nameEditor) {
        // YES on a row of SAVE PROJECT AS (the current slot's own row) opens the name editor: the submenu cursor was on the wrong item.
        await this.tap(keys.NO, SETTLE_MS);
        throw new Error(`${what}: SAVE PROJECT AS opened instead of LOAD PROJECT. Nothing was saved.`);
      }
      if (top === views.confirm) {
        // A dialog is answered only when the caller's policy lets the current project go and its text is a discard question (finding 168): loading over such a project
        // asks "SAVE '<name>' BEFORE LOADING? Y/N" (YES would open SAVE PROJECT AS, so NO) and then "ANY CHANGES WILL BE LOST. PROCEED WITH LOADING? Y/N" (YES).
        // The "SAVE '<name>' BEFORE LOADING" text also appears over a saved project, where NO discards the user's changes: the policy decides by the slot and name read now.
        await this.answerDiscard(policy, what);
      }
      if ((await clock.now()) - start >= withinMs) throw new Error(`${what}: no ${kind} within ${withinMs / 1000} s.`);
    }
  }

  private async verifyCurrent(expected: number, what: string): Promise<void> {
    const { state, clock } = this.deps;
    try {
      await poll(
        clock,
        () => state.currentSlot(),
        (slot) => slot === expected,
        { withinMs: 3000, message: what },
      );
    } catch (error) {
      if (!(error instanceof PollTimeout)) throw error;
      throw new Error(`${what}: the device's current project slot is ${await state.currentSlot()}, not ${expected}.`);
    }
  }

  /** LOAD PROJECT > the "--- CREATE NEW" row (id -1, selected by its id); confirmed by PROJECT_LOADED of no slot (-1) and the current slot byte. */
  async createNew({ policy }: { policy?: ConfirmPolicy } = {}): Promise<RuntimeEvent | undefined> {
    const { keys } = this.deps;
    await this.drain();
    const first = await this.snapshot();
    const what = `CREATE NEW (current project ${projectLabel(first.current, first.slots.find((entry) => entry.slot === first.current)?.name)})`;
    await this.toMain(what, policy);
    await this.openItem(0);
    await this.lists.selectId('LOAD PROJECT', -1);
    await this.tap(keys.YES, SETTLE_MS);
    const loaded = await this.awaitEvent('PROJECT_LOADED', what, { policy });
    if (loaded && slotOf(loaded) !== -1)
      throw new Error(`CREATE NEW loaded slot ${slotOf(loaded!) + 1}, not a new project.`);
    await this.verifyCurrent(-1, 'CREATE NEW');
    await this.toMain(what, policy);
    return loaded;
  }

  /**
   * SAVE PROJECT of the current project to its own slot (FUNC+SETTINGS, the confirm "SAVE ALL PATTERNS AND PROJ SETTINGS? Y/N", YES). The current project must be
   * in the slot table. Confirmed by PROJECT_SAVED of that slot and by the slot table still listing it under the same name. Returns the slot and its name.
   */
  async saveCurrent(): Promise<{ slot: number; name: string }> {
    const { keys, views, session, state } = this.deps;
    await this.drain();
    const { current, slots } = await this.snapshot();
    const before = slots.find((entry) => entry.slot === current);
    if (!before) throw new Error('The current project has no saved slot, so SAVE PROJECT cannot save it.');
    const what = `SAVE PROJECT ${projectLabel(current, before.name)}`;
    await this.toMain(what);
    try {
      await session.remoteKey(keys.FUNC, true);
      await this.tap(keys.SETTINGS, SETTLE_MS);
    } finally {
      await session.remoteKey(keys.FUNC, false);
    }
    await this.expectView([views.confirm], what);
    if (!SAVE_CONFIRM.test(await state.confirmText()))
      return await this.asking(what, ' (expected "SAVE ALL PATTERNS")');
    await this.tap(keys.YES, SETTLE_MS);
    const saved = await this.awaitEvent('PROJECT_SAVED', what);
    if (saved && slotOf(saved) !== current)
      throw new Error(`${what}: the device saved slot ${slotOf(saved!) + 1} instead of slot ${current + 1}.`);
    const after = (await this.deps.state.occupied()).find((entry) => entry.slot === current);
    if (after?.name !== before.name)
      throw new Error(
        `${what}: the slot table shows ${after ? `'${after.name}'` : 'no project'} in slot ${current + 1} after the save.`,
      );
    await this.toMain(what);
    return { slot: current, name: before.name };
  }

  /**
   * SAVE PROJECT AS `slot`, which the slot table must show free (checked before any key); the name editor must open after YES on it, and YES there saves.
   * Confirmed by PROJECT_SAVED of the slot and the slot table.
   */
  async saveAs(slot: number, { policy }: { policy?: ConfirmPolicy } = {}): Promise<RuntimeEvent | undefined> {
    const { keys, views, state } = this.deps;
    const before = await this.snapshot();
    const taken = before.slots.find((entry) => entry.slot === slot);
    if (taken && !policy?.overwriteIf?.(taken))
      throw new Error(`Slot ${slot + 1} already holds the project '${taken.name}'. Nothing was pressed.`);
    await this.drain();
    await this.openItem(1);
    await this.lists.selectId('SAVE PROJECT AS', slot);
    await this.tap(keys.YES, SETTLE_MS);
    await this.expectView([views.nameEditor], `SAVE PROJECT AS slot ${slot + 1}`, {
      onConfirm: taken ? 'accept' : 'cancel',
    });
    await this.tap(keys.YES, SETTLE_MS);
    const saved = await this.awaitEvent('PROJECT_SAVED', `Saving slot ${slot + 1}`);
    if (saved && slotOf(saved) !== slot) throw new SavedElsewhereError(slotOf(saved), slot);
    if (!(await state.occupied()).some((entry) => entry.slot === slot))
      throw new Error(`Slot ${slot + 1} is not in the device's slot table after the save.`);
    await this.toMain();
    return saved;
  }

  /**
   * LOAD PROJECT `target`, which the slot table must show occupied (checked before any key); confirmed by PROJECT_LOADED of it and the current slot byte.
   * A confirm ("Save '<name>' before loading") stops the flow with no key pressed: save the current project first (`saveCurrent`). `discardCreated` is the
   * exception: the current project is a new one that this run created and never saved, so the two confirms ("Save before loading", then "changes will be lost") are answered NO and YES while the slot byte reads -1.
   */
  async load(
    target: number,
    { discardCreated = false, policy }: { discardCreated?: boolean; policy?: ConfirmPolicy } = {},
  ): Promise<RuntimeEvent | undefined> {
    const allowed = policy ?? (discardCreated ? DISCARD_NEW : undefined);
    const { keys } = this.deps;
    const { current: from, slots } = await this.snapshot();
    const rows = slots.map((entry) => entry.slot);
    if (!rows.includes(target)) throw new Error(`Slot ${target + 1} holds no project on the device.`);
    const what = `LOAD PROJECT ${projectLabel(target, slots.find((entry) => entry.slot === target)?.name)}, current project ${projectLabel(from, slots.find((entry) => entry.slot === from)?.name)}`;
    await this.drain();
    await this.toMain(what, allowed);
    await this.openItem(0);
    await this.lists.selectId('LOAD PROJECT', target);
    await this.tap(keys.YES, SETTLE_MS);
    const loaded = await this.awaitEvent('PROJECT_LOADED', what, { policy: allowed });
    if (loaded && slotOf(loaded) !== target)
      throw new Error(`LOAD PROJECT loaded slot ${slotOf(loaded!) + 1}, not slot ${target + 1}.`);
    await this.verifyCurrent(target, `LOAD PROJECT slot ${target + 1}`);
    await this.toMain(what, allowed);
    return loaded;
  }

  /** Presses no key: waits for the user to load `target` on the device, confirmed by PROJECT_LOADED of it and the current slot byte. */
  async waitForLoad(target: number, withinMs: number): Promise<RuntimeEvent> {
    const { events, clock, signal } = this.deps;
    await this.drain();
    const start = await clock.now();
    for (;;) {
      signal?.throwIfAborted();
      const hit = await events.tryUntil('PROJECT_LOADED', (event) => slotOf(event) === target, { withinMs: 1000 });
      if (hit) {
        await this.verifyCurrent(target, `Project ${target + 1} loaded`);
        return hit;
      }
      if ((await clock.now()) - start >= withinMs)
        throw new Error(
          `Project ${target + 1} was not loaded on the device within ${Math.round(withinMs / 60_000)} minutes.`,
        );
    }
  }
}

type PanelDevice = Pick<DeviceRecord, 'id' | 'inputKeys' | 'firmware' | 'projectFlow'>;

/** A panel on a connected session, listening to the runtime log, with its view observer armed. Call `close()` when the flow is over. */
export async function projectPanelFor(
  session: DkSession,
  device: PanelDevice,
  signal?: AbortSignal,
  options: Pick<ProjectPanelDeps, 'acceptPopupOk' | 'onScreen'> = {},
): Promise<ProjectPanel> {
  const { fw_id } = await session.info();
  const version = device.firmware.find((f) => fw_id && f.sha256.startsWith(fw_id))?.version;
  const facts = version ? device.projectFlow?.[version] : undefined;
  if (!facts)
    throw new Error(
      `The ${device.id} device file has no [project_flow] for the running firmware${version ? ` ${version}` : ''}.`,
    );
  const events = new RuntimeEvents(session, session.clock);
  await events.listen();
  const state = await projectStateFor(session, facts);
  return new ProjectPanel({
    session,
    events,
    clock: session.clock,
    keys: panelKeys(device),
    state,
    views: facts.views,
    menu: menuReaderFor(session, facts.menu),
    projectMenuItems: facts.projectMenuItems,
    slotCount: facts.slotTable.count,
    signal,
    ...options,
  });
}
