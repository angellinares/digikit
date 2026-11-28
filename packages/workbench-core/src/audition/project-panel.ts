// The stock project menus (SETTINGS > PROJECT) driven over `digikit/remote` keys and checked closed-loop on what `digikit/debug` shows over USB
// (finding 160): the top view after each key, the transport, the current slot and the slot table by PEEK, and the runtime event that ends each flow.
// The key codes come from the device file (`[input.keys]`), the addresses from its `[project_flow]`.
// Menu layout: LOAD PROJECT lists the occupied slots in slot order, then CREATE NEW, and opens on the current slot's row (the lists do not wrap);
// SAVE PROJECT AS lists all slots and opens on the current slot (slot 0 when none is current). The list cursor is not readable: its row follows from the slot table.
// Every flow starts by returning to the main screen; a confirm dialog nobody expected is answered NO and fails the flow; nothing is pressed again after a missing event.
import {
  PollTimeout,
  RuntimeEvents,
  poll,
  waitClock,
  type Clock,
  type DkSession,
  type RuntimeEvent,
} from '@digi/dk-session';
import type { DeviceRecord, ProjectFlowFacts } from '@digi/devices';
import { projectStateFor, type ProjectState, type SlotEntry } from './project-state.ts';

const KEY_NAMES = ['SETTINGS', 'YES', 'NO', 'UP', 'DOWN', 'STOP', 'AMP', 'FX'] as const;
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
  signal?: AbortSignal;
}

const HOLD_MS = 40;
const SETTLE_MS = 400;
const CURSOR_MS = 60;
const EVENT_MS = 30_000;
const VIEW_MS = 4000;
/** How long a load that was started just before is waited for. */
const LATE_LOAD_MS = 2000;
/** Slices of an event wait, between which the top view is checked for a dialog nobody expected. */
const SLICE_MS = 500;
/** NO presses that leave any menu depth (the deepest is SETTINGS > PROJECT > list > editor). */
const BACK_PRESSES = 8;

/** The slot that a project event carries; an event without one is not read as slot 0. */
export function slotOf(event: RuntimeEvent): number {
  const raw: unknown = event.args[0];
  const value = typeof raw === 'string' && raw.trim() === '' ? NaN : Number(raw);
  if (raw === undefined || raw === null || !Number.isFinite(value)) throw new Error(`${event.kind} carries no slot.`);
  return value | 0;
}

const hex = (value: number) => '0x' + (value >>> 0).toString(16);

/** SAVE AS reported another slot than the one chosen: the project now sits in `slot` (0-based). */
export class SavedElsewhereError extends Error {
  readonly slot: number;
  constructor(slot: number, intended: number) {
    super(`The project was saved in slot ${slot + 1}, not ${intended + 1}.`);
    this.slot = slot;
  }
}

export interface ProjectSnapshot {
  /** The current project's slot, or -1. */
  current: number;
  slots: SlotEntry[];
}

export class ProjectPanel {
  private readonly deps: ProjectPanelDeps;

  constructor(deps: ProjectPanelDeps) {
    this.deps = deps;
  }

  /** The same panel with another abort signal (a restore that a cancelled run must still be able to make). */
  withSignal(signal: AbortSignal | undefined): ProjectPanel {
    return new ProjectPanel({ ...this.deps, signal });
  }

  /** Releases what the panel armed on the device. Call once, on the panel that was made by `projectPanelFor`. */
  close(): Promise<void> {
    return this.deps.state.close();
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

  private async moves(from: number, to: number): Promise<void> {
    const { keys } = this.deps;
    for (let i = 0; i < Math.abs(to - from); i++) await this.tap(to > from ? keys.DOWN : keys.UP, CURSOR_MS);
  }

  /** Forget events from before the next flow, so a stale one never confirms it. */
  private async drain(): Promise<void> {
    await this.deps.events.tryUntil('PROJECT_LOADED', () => false, { withinMs: 0 });
  }

  private isProgress(view: number): boolean {
    return this.deps.views.progress.includes(view);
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

  /** A confirm dialog nobody expected is answered NO, and the flow stops. */
  private async refuseConfirm(what: string): Promise<never> {
    const { state, clock, keys, views } = this.deps;
    await this.tap(keys.NO, SETTLE_MS);
    const gone = await poll(
      clock,
      () => state.topView(),
      (view) => view !== views.confirm,
      {
        withinMs: VIEW_MS,
        message: 'The confirm dialog stayed open after NO',
        retry: false,
      },
    ).then(
      () => true,
      () => false,
    );
    throw new Error(
      `${what}: the device asked for a confirmation that this flow does not expect. It was answered NO${gone ? '' : ', but the dialog is still open'}.`,
    );
  }

  /** Waits for one of the views `accept` after a key; an unexpected confirm dialog is answered NO. */
  private async expectView(accept: readonly number[], what: string): Promise<number> {
    const { state, clock, views } = this.deps;
    try {
      const view = await poll(
        clock,
        () => state.topView(),
        (v) => accept.includes(v) || v === views.confirm,
        {
          withinMs: VIEW_MS,
          message: what,
        },
      );
      if (!accept.includes(view)) return await this.refuseConfirm(what);
      return view;
    } catch (error) {
      if (!(error instanceof PollTimeout)) throw error;
      throw new Error(
        `${what}: the device shows view ${hex(await state.topView())}, not ${accept.map(hex).join(' or ')}.`,
      );
    }
  }

  /** NO until the main screen is on top: a progress view is waited out first, every press answers whatever is open (a confirm dialog gets NO). */
  async toMain(): Promise<void> {
    const { state, clock, keys, views } = this.deps;
    for (let presses = 0; ; presses++) {
      await this.settle();
      const top = await state.topView();
      if (top === views.main) return;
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
  async quiesce(): Promise<number | undefined> {
    await this.drain();
    await this.toMain();
    const late = await this.deps.events.tryUntil('PROJECT_LOADED', () => true, { withinMs: LATE_LOAD_MS });
    if (!late) return undefined;
    await this.toMain();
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

  /** The main screen, then SETTINGS, PROJECT, then item 0 (LOAD PROJECT) or 1 (SAVE PROJECT AS): the PROJECT menu keeps its cursor, so two UP presses first. */
  private async openItem(item: 0 | 1): Promise<void> {
    const { keys, views } = this.deps;
    await this.toMain();
    await this.tap(keys.SETTINGS, SETTLE_MS);
    await this.expectView([views.settings], 'SETTINGS');
    await this.tap(keys.YES, SETTLE_MS);
    await this.expectView([views.project], 'SETTINGS > PROJECT');
    for (let i = 0; i < 2; i++) await this.tap(keys.UP, 200);
    for (let i = 0; i < item; i++) await this.tap(keys.DOWN, 200);
    await this.tap(keys.YES, SETTLE_MS);
    await this.expectView([views.list], item === 0 ? 'LOAD PROJECT' : 'SAVE PROJECT AS');
  }

  /** The first runtime event of `kind` after the last key. A confirm dialog that opens meanwhile is answered NO and fails the wait; so does a timeout. */
  private async awaitEvent(
    kind: 'PROJECT_LOADED' | 'PROJECT_SAVED',
    what: string,
    { discard = false, withinMs = EVENT_MS } = {},
  ): Promise<RuntimeEvent> {
    const { events, state, clock, views, keys, signal } = this.deps;
    const start = await clock.now();
    let answered = false;
    for (;;) {
      signal?.throwIfAborted();
      const hit = await events.tryUntil(kind, () => true, { withinMs: SLICE_MS });
      if (hit) return hit;
      if ((await state.topView()) === views.confirm) {
        if (!discard || answered) return await this.refuseConfirm(what);
        // The one question the caller expects (a project with unsaved changes is discarded): YES once, then the load must come.
        answered = true;
        await this.tap(keys.YES, SETTLE_MS);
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

  /** LOAD PROJECT > CREATE NEW (the row after the occupied slots); confirmed by PROJECT_LOADED of no slot (-1) and the current slot byte. */
  async createNew(): Promise<RuntimeEvent> {
    const { keys } = this.deps;
    await this.drain();
    await this.toMain();
    const { current, slots } = await this.snapshot();
    const rows = slots.map((entry) => entry.slot);
    await this.openItem(0);
    await this.moves(Math.max(rows.indexOf(current), 0), rows.length);
    await this.tap(keys.YES, SETTLE_MS);
    const loaded = await this.awaitEvent('PROJECT_LOADED', 'CREATE NEW');
    if (slotOf(loaded) !== -1) throw new Error(`CREATE NEW loaded slot ${slotOf(loaded) + 1}, not a new project.`);
    await this.verifyCurrent(-1, 'CREATE NEW');
    await this.toMain();
    return loaded;
  }

  /**
   * SAVE PROJECT AS `slot`, which the slot table must show free (checked before any key); the name editor must open after YES on it, and YES there saves.
   * Confirmed by PROJECT_SAVED of the slot and the slot table.
   */
  async saveAs(slot: number): Promise<RuntimeEvent> {
    const { keys, views, state } = this.deps;
    const before = await this.snapshot();
    const taken = before.slots.find((entry) => entry.slot === slot);
    if (taken) throw new Error(`Slot ${slot + 1} already holds the project ${taken.name}.`);
    await this.drain();
    await this.openItem(1);
    await this.moves(Math.max(before.current, 0), slot);
    await this.tap(keys.YES, SETTLE_MS);
    await this.expectView([views.nameEditor], `SAVE PROJECT AS slot ${slot + 1}`);
    await this.tap(keys.YES, SETTLE_MS);
    const saved = await this.awaitEvent('PROJECT_SAVED', `Saving slot ${slot + 1}`);
    if (slotOf(saved) !== slot) throw new SavedElsewhereError(slotOf(saved), slot);
    if (!(await state.occupied()).some((entry) => entry.slot === slot))
      throw new Error(`Slot ${slot + 1} is not in the device's slot table after the save.`);
    await this.toMain();
    return saved;
  }

  /**
   * LOAD PROJECT `target`, which the slot table must show occupied (checked before any key); confirmed by PROJECT_LOADED of it and the current slot byte.
   * `discard`: the current project is disposable (the emulator's test project), so the one confirm that a load with unsaved changes may ask is answered YES.
   */
  async load(target: number, { discard = false } = {}): Promise<RuntimeEvent> {
    const { keys } = this.deps;
    const { slots } = await this.snapshot();
    const rows = slots.map((entry) => entry.slot);
    if (!rows.includes(target)) throw new Error(`Slot ${target + 1} holds no project on the device.`);
    await this.drain();
    await this.toMain();
    const { current } = await this.snapshot();
    await this.openItem(0);
    await this.moves(Math.max(rows.indexOf(current), 0), rows.indexOf(target));
    await this.tap(keys.YES, SETTLE_MS);
    const loaded = await this.awaitEvent('PROJECT_LOADED', `LOAD PROJECT slot ${target + 1}`, { discard });
    if (slotOf(loaded) !== target)
      throw new Error(`LOAD PROJECT loaded slot ${slotOf(loaded) + 1}, not slot ${target + 1}.`);
    await this.verifyCurrent(target, `LOAD PROJECT slot ${target + 1}`);
    await this.toMain();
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
    signal,
  });
}
