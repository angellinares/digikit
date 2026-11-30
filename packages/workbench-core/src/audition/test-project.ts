// A test project on the target: create a new one, save it in a slot that the device shows free, and later load the original again, through the stock menus
// (`ProjectPanel`) over any DkSession. The same code runs on the emulator and over USB. The journal is written before each mutation, so an
// interrupted run can be restored at the next start. The original project is the one the device has loaded (its current slot byte).
import type { DkInfoFull, DkSession } from '@digi/dk-session';
import type { KeyValue } from '../storage.ts';
import type { WorkbenchRegistry as Registry } from '../data/workbench-devices';
import {
  endEvent,
  projectLabel,
  projectPanelFor,
  slotOf,
  SavedElsewhereError,
  type ProjectPanel,
} from './project-panel.ts';
import { parseSlotTable, type SlotEntry } from './project-state.ts';

const SLOTS = 128;
/** How long the user has to load the original project on the device (the flow waits, and a cancel ends the wait). */
export const USER_RESTORE_MS = 15 * 60_000;

export interface TestProjectRecord {
  /** The device id of the profile and the identity of its running firmware (`fw_id/image_id`). */
  device: string;
  identity: string;
  /** The unit (`unitOf`): the strongest identity INFO gives, which is not a serial number. */
  unit: string;
  module: string;
  originalSlot: number;
  /** The slot of the kept test project; -1 when the run keeps none (the new project is discarded at the restore). */
  testSlot: number;
  /** The name the device shows for the saved test project. */
  testName?: string;
  /** The occupied slots and their names when the flow began (the test slot was free): a different card does not hold them all. */
  slots: SlotEntry[];
  at: string;
  /** `planned`: before the first key; `created`: a new project is current (with no test slot it is the run's own, unsaved project); `saved`: it is saved in the test slot. */
  stage: 'planned' | 'created' | 'saved';
}

/**
 * What tells two units of one model apart. The INFO reply has no serial number, so this is the flashed image id with the card's capacity in sectors; the journal
 * adds the names of the saved projects (`TestProjectRecord.slots`), which `sameUnit` checks.
 */
export function unitOf(info: { image_id?: DkInfoFull['image_id']; card_sectors?: DkInfoFull['card_sectors'] }): string {
  return `image ${info.image_id ?? '?'} card ${info.card_sectors ?? '?'}`;
}

/** The unit matches the journal and every project the flow saw is still in its slot under its name (other projects may have been added). */
export function sameUnit(
  record: Pick<TestProjectRecord, 'unit' | 'slots' | 'testSlot'>,
  unit: string,
  slots: readonly SlotEntry[],
): boolean {
  return (
    record.unit === unit &&
    record.slots.every(
      (known) => known.slot === record.testSlot || slots.some((s) => s.slot === known.slot && s.name === known.name),
    )
  );
}

export interface TestProjectJournal {
  read(): Promise<TestProjectRecord | undefined>;
  write(record: TestProjectRecord): Promise<void>;
  clear(): Promise<void>;
}

export function keyValueJournal(store: KeyValue, key = 'dsp.targetTest.project'): TestProjectJournal {
  return {
    async read() {
      const text = store.get(key);
      if (!text) return undefined;
      try {
        return JSON.parse(text) as TestProjectRecord;
      } catch {
        return undefined;
      }
    },
    async write(record) {
      store.set(key, JSON.stringify(record));
    },
    async clear() {
      store.remove(key);
    },
  };
}

/** A journal that lasts as long as the process (a rehearsal on a private emulator). */
export function memoryJournal(): TestProjectJournal {
  let held: TestProjectRecord | undefined;
  return {
    read: async () => held,
    write: async (record) => void (held = record),
    clear: async () => void (held = undefined),
  };
}

export interface TestProjectPlan {
  module: string;
  /** The 0-based slot of the test project: the device's slot table must show it free. Absent: the highest-numbered empty slot. */
  testSlot?: number;
  /** Save the test project (SAVE AS in `testSlot`, or the highest empty slot) and keep it. Off: the new project is discarded at the restore and no slot is used. */
  keep?: boolean;
  /**
   * The user approved saving the current project to its own slot before CREATE NEW: unsaved changes are not readable over USB, and the device asks "Save before
   * loading" on a dirty project, where NO discards them. The flow saves first, so that no such question comes.
   */
  saveApproved: boolean;
  /** The library module that brings in the project service (`projectCarrier`): the target must have it loaded. */
  projectCarrier: string;
}

export interface ProjectFlowStep {
  action: string;
  outcome: 'pass' | 'fail';
  evidence?: object;
  error?: string;
}

export interface TestProjectReport {
  /** The slot the test project was saved in (the slot the device reported, when it differs from the plan); -1 when it is not kept. */
  testSlot: number;
  testName?: string;
  /** The slot the device had loaded when the flow began (-1 until read). */
  originalSlot: number;
  /** The original project's name in the slot table (a slot number alone is not enough: names repeat). */
  originalName?: string;
  steps: ProjectFlowStep[];
  restoration: { outcome: 'pass' | 'fail' | 'skipped'; error?: string };
}

/** Runs one named step of the flow; a caller with its own step list passes its own. */
export type StageRunner = <T extends object>(action: string, run: () => Promise<T>) => Promise<T>;

export interface TestProjectDeps {
  session: Pick<DkSession, 'remoteState' | 'modules'>;
  panel: ProjectPanel;
  /** Does the restoring (without the abort of the run, so a cancelled run still puts the project back). */
  restorePanel?: ProjectPanel;
  journal: TestProjectJournal;
  device: { id: string; identity: string; unit: string };
  /**
   * Called with what the user is asked to do while the flow waits for them (undefined when the wait is over). The restore loads the original project itself;
   * only when the panel refuses or fails, a caller with `onNotice` falls back to asking the user to load it (USER_RESTORE_MS, cancelled by the restore
   * panel's signal). A caller without it gets the error.
   */
  onNotice?: (notice: string | undefined) => void;
  stage?: StageRunner;
  now?: () => Date;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

function checkSlot(slot: number) {
  if (!Number.isInteger(slot) || slot < 0 || slot >= SLOTS) throw new Error('A project slot is 1 to 128.');
}

/**
 * Gets project `original` current again: the load is skipped when the device already has it. When the test project (`testSlot`) is current, it is saved to its own
 * slot first (SAVE PROJECT), so that the load gets no "Save before loading" question. The panel loads it (rows from the slot table, each key checked against
 * the expected view); a confirm or an unexpected view stops it with no key pressed. With `onNotice` that falls back to asking the user to load it.
 * `discardCreated`: the current project is the one this run created and never saved (the journal says so): the "changes will be lost" confirm of the load is
 * answered YES (discard), and only while the current slot byte is -1.
 */
export async function restoreOriginal(
  panel: ProjectPanel,
  original: number,
  onNotice?: TestProjectDeps['onNotice'],
  testSlot?: number,
  step?: StageRunner,
  discardCreated = false,
): Promise<{ slot: number; already?: true; savedTest?: { slot: number; name: string }; manual?: string }> {
  let savedTest: { slot: number; name: string } | undefined;
  let refusal: string;
  try {
    // The shortcut needs a settled device: main screen (NO only), no load in flight, no late load of another project, and then the slot byte.
    const late = await panel.quiesce();
    if ((late === undefined || late === original) && (await panel.snapshot()).current === original)
      return { slot: original, already: true };
    if (testSlot !== undefined && (await panel.snapshot()).current === testSlot) {
      const save = () => panel.saveCurrent();
      savedTest = await (step ? step('project-save-test-again', save) : save());
    }
    return { slot: slotOf(endEvent(await panel.load(original, { discardCreated }))), savedTest };
  } catch (error) {
    if (!onNotice || panel.aborted) throw error;
    refusal = message(error);
  }
  const label = projectLabel(original, (await panel.snapshot()).slots.find((entry) => entry.slot === original)?.name);
  onNotice(`Load project ${label} on the device. Waiting for it…`);
  try {
    return { slot: slotOf(await panel.waitForLoad(original, USER_RESTORE_MS)), savedTest, manual: refusal };
  } finally {
    onNotice(undefined);
  }
}

export class TestProject {
  readonly report: TestProjectReport;
  private mutated = false;
  private original = -1;
  private slots: SlotEntry[] = [];
  private testSlot = -1;
  private testName: string | undefined;
  /** CREATE NEW ran and the project was not saved: the restore may discard it. */
  private created = false;

  private readonly deps: TestProjectDeps;
  private readonly plan: TestProjectPlan;

  constructor(deps: TestProjectDeps, plan: TestProjectPlan) {
    this.deps = deps;
    this.plan = plan;
    this.testSlot = plan.keep ? (plan.testSlot ?? -1) : -1;
    this.report = { testSlot: this.testSlot, originalSlot: -1, steps: [], restoration: { outcome: 'skipped' } };
  }

  private run: StageRunner = async (action, run) => {
    if (this.deps.stage) return this.deps.stage(action, run);
    const step: ProjectFlowStep = { action, outcome: 'pass' };
    this.report.steps.push(step);
    try {
      const value = await run();
      step.evidence = value;
      return value;
    } catch (error) {
      step.outcome = 'fail';
      step.error = message(error);
      throw error;
    }
  };

  private async record(stage: TestProjectRecord['stage']): Promise<void> {
    const { device, journal, now = () => new Date() } = this.deps;
    await journal.write({
      device: device.id,
      identity: device.identity,
      unit: device.unit,
      module: this.plan.module,
      originalSlot: this.original,
      testSlot: this.testSlot,
      testName: this.testName,
      slots: this.slots,
      at: now().toISOString(),
      stage,
    });
  }

  /**
   * Checks everything that can be checked, then creates the test project and saves it in the test slot. `configure` runs on the new project before it is
   * saved (Track 1 setup). After a failure that follows the first key, call `restore()`.
   */
  async setup(configure?: () => Promise<void>): Promise<void> {
    const { session, panel, journal } = this.deps;
    const { saveApproved } = this.plan;
    let testSlot = -1;
    await this.run('project-preflight', async () => {
      if (this.plan.keep && this.plan.testSlot !== undefined) checkSlot(this.plan.testSlot);
      if (!saveApproved)
        throw new Error('Approve saving the current project first: unsaved changes cannot be read from the device.');
      const left = await journal.read();
      if (left) throw new Error(`A test run left project ${left.originalSlot + 1} unrestored. Restore it first.`);
      if (!(await session.remoteState()).enabled) throw new Error('Enable Remote Control on the selected target.');
      const { projectCarrier } = this.plan;
      if (!(await session.modules()).some(({ name }) => name === projectCarrier))
        throw new Error(`Load ${projectCarrier} on the target: it brings the project service.`);
      const { current, slots } = await panel.snapshot();
      const original = slots.find((entry) => entry.slot === current);
      if (!original)
        throw new Error('The device has no saved project loaded. Save your current project in a slot first.');
      if (!this.plan.keep) {
        testSlot = -1;
      } else if (this.plan.testSlot === undefined) {
        const used = new Set(slots.map((entry) => entry.slot));
        for (let slot = SLOTS - 1; slot >= 0 && testSlot < 0; slot--) if (!used.has(slot)) testSlot = slot;
        if (testSlot < 0) throw new Error('No empty project slot on the device: delete or move a project first.');
      } else {
        testSlot = this.plan.testSlot;
        const taken = slots.find((entry) => entry.slot === testSlot);
        if (taken)
          throw new Error(`Slot ${testSlot + 1} already holds the project '${taken.name}'. Choose another test slot.`);
      }
      this.testSlot = this.report.testSlot = testSlot;
      this.original = current;
      this.slots = slots;
      this.report.originalSlot = current;
      this.report.originalName = original.name;
      await panel.ensureStopped();
      return { testSlot, originalSlot: current, originalName: original.name };
    });
    // The clean state before CREATE NEW: no step after this one meets "Save before loading".
    await this.run('project-save-current', async () => {
      const saved = await panel.saveCurrent();
      return { ...saved, label: projectLabel(saved.slot, saved.name) };
    });
    await this.record('planned');
    this.mutated = true;
    await this.run('project-create-new', async () => ({ slot: slotOf(endEvent(await panel.createNew())) }));
    this.created = true;
    await this.record('created');
    if (configure) await configure();
    if (!this.plan.keep) return;
    await this.run('project-save-test', async () => {
      try {
        await panel.saveAs(testSlot);
      } catch (error) {
        if (!(error instanceof SavedElsewhereError)) throw error;
        // The project is in another slot: the journal and the report name that one, and the run is still restored.
        this.testSlot = this.report.testSlot = error.slot;
        await this.record('saved');
        throw new Error(
          `test project saved in slot ${error.slot + 1} instead of ${testSlot + 1} — delete it. ${error.message}`,
        );
      }
      const name = (await panel.snapshot()).slots.find((entry) => entry.slot === testSlot)?.name;
      this.testName = this.report.testName = name;
      return { slot: testSlot, name };
    });
    await this.record('saved');
  }

  /**
   * Gets the original project loaded again; the journal is cleared only after the device shows it loaded (PROJECT_LOADED and the current slot byte).
   * Never throws: the outcome is in the report.
   */
  async restore(): Promise<void> {
    if (!this.mutated) return;
    const { journal, onNotice } = this.deps;
    const panel = this.deps.restorePanel ?? this.deps.panel;
    try {
      await this.run('project-restore-original', () =>
        restoreOriginal(
          panel,
          this.original,
          onNotice,
          this.testSlot >= 0 ? this.testSlot : undefined,
          this.run,
          this.created && this.testSlot < 0,
        ),
      );
      await journal.clear();
      this.report.restoration = { outcome: 'pass' };
    } catch (error) {
      this.report.restoration = { outcome: 'fail', error: message(error) };
    }
  }
}

/** The project the connected device has loaded (slot -1: none) with its name from the slot table, read by PEEK; undefined when the running firmware has no `[project_flow]` facts. */
export async function currentProject(
  session: DkSession,
  devices: Registry,
): Promise<{ slot: number; name?: string } | undefined> {
  const info = await session.info();
  const profile = devices.devices.find(({ id }) => info.port === id || info.port.startsWith(id + '-'));
  const version = profile?.firmware.find((f) => info.fw_id && f.sha256.startsWith(info.fw_id))?.version;
  const facts = version ? profile?.projectFlow?.[version] : undefined;
  if (!facts) return undefined;
  const slot = ((await session.peek(facts.currentSlotByte, 1))[0]! << 24) >> 24;
  const { slotTable: table } = facts;
  const pointer = await session.peek(facts.mmcfsPointer, 4);
  const base = new DataView(pointer.buffer, pointer.byteOffset, pointer.byteLength).getUint32(0);
  const entries = parseSlotTable(await session.peek(base + table.offset, table.count * table.stride), table);
  return { slot, name: entries.find((entry) => entry.slot === slot)?.name };
}

/**
 * Gets the original project of an interrupted run (the journal of an earlier start) loaded again on the connected device, then clears the journal. The
 * journal must belong to this unit. `onNotice` and `signal` as in `TestProjectDeps`; `signal` cancels the wait for the user.
 */
export async function restorePendingProject(
  session: DkSession,
  devices: Registry,
  journal: TestProjectJournal,
  options: { signal?: AbortSignal; onNotice?: TestProjectDeps['onNotice'] },
): Promise<void> {
  const record = await journal.read();
  if (!record) return;
  const info = await session.info();
  const profile = devices.devices.find(({ id }) => info.port === id || info.port.startsWith(id + '-'));
  if (profile?.id !== record.device)
    throw new Error(`The unrestored project belongs to a ${record.device}. Connect it.`);
  if (!(await session.remoteState()).enabled) throw new Error('Enable Remote Control on the selected target.');
  const panel = await projectPanelFor(session, profile, options.signal);
  try {
    const { slots } = await panel.snapshot();
    if (record.identity !== `${info.fw_id}/${info.image_id}` || !sameUnit(record, unitOf(info), slots))
      throw new Error(
        `The unrestored project belongs to another ${record.device} (or its saved projects changed). Connect the unit of that run.`,
      );
    await restoreOriginal(
      panel,
      record.originalSlot,
      options.onNotice,
      record.testSlot >= 0 ? record.testSlot : undefined,
      undefined,
      // Never discard here: an unsaved project on the device now may be the user's own, not the one the interrupted run created.
      // The load's confirm stops the panel, and the user resolves it on the device (the manual prompt).
      false,
    );
    await journal.clear();
  } finally {
    await panel.close();
  }
}
