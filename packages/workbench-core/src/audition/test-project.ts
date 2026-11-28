// A test project on the target: create a new one, save it in a slot that the device shows free, and later load the original again, through the stock menus
// (`ProjectPanel`) over any DkSession. The same code runs on the emulator and over USB. The journal is written before each mutation, so an
// interrupted run can be restored at the next start. The original project is the one the device has loaded (its current slot byte).
import type { DkInfoFull, DkSession } from '@digi/dk-session';
import type { KeyValue } from '../storage.ts';
import type { Registry } from '@digi/devices';
import { projectPanelFor, slotOf, SavedElsewhereError, type ProjectPanel } from './project-panel.ts';
import type { SlotEntry } from './project-state.ts';

export const PROJECT_MANAGER = 'digikit/project-manager';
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
  testSlot: number;
  /** The name the device shows for the saved test project. */
  testName?: string;
  /** The occupied slots and their names when the flow began (the test slot was free): a different card does not hold them all. */
  slots: SlotEntry[];
  at: string;
  /** `planned`: before the first key; `created`: a new project is current; `saved`: it is saved in the test slot. */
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
  /** The 0-based slot of the test project: the device's slot table must show it free. */
  testSlot: number;
  /** The user saved the current project: unsaved changes are not readable over USB and a new project leaves them behind. */
  unsavedConfirmed: boolean;
}

export interface ProjectFlowStep {
  action: string;
  outcome: 'pass' | 'fail';
  evidence?: object;
  error?: string;
}

export interface TestProjectReport {
  /** The slot the test project was saved in (the slot the device reported, when it differs from the plan). */
  testSlot: number;
  testName?: string;
  /** The slot the device had loaded when the flow began (-1 until read). */
  originalSlot: number;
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
   * `panel`: the flow loads the original project itself (the emulator rehearsal, where the slots are known). `user`: it asks the user to load it on the device
   * and waits (USER_RESTORE_MS, cancelled by the restore panel's signal).
   */
  restore: 'panel' | 'user';
  /** What the user is asked to do while the flow waits for them; undefined when the wait is over. */
  onNotice?: (notice: string | undefined) => void;
  stage?: StageRunner;
  now?: () => Date;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

function checkSlot(slot: number) {
  if (!Number.isInteger(slot) || slot < 0 || slot >= SLOTS) throw new Error('A project slot is 1 to 128.');
}

/** Gets project `original` current again: the load is skipped when the device already has it. */
export async function restoreOriginal(
  panel: ProjectPanel,
  original: number,
  mode: TestProjectDeps['restore'],
  onNotice?: TestProjectDeps['onNotice'],
): Promise<{ slot: number; already?: true }> {
  // The shortcut needs a settled device: main screen (NO only), no load in flight, no late load of another project, and then the slot byte.
  let late: number | undefined;
  let settled = true;
  try {
    late = await panel.quiesce();
  } catch (error) {
    if (mode === 'panel') throw error;
    settled = false; // the user is asked below; a view that will not close must not block that
  }
  if (settled && (late === undefined || late === original) && (await panel.snapshot()).current === original)
    return { slot: original, already: true };
  // The emulator's test project is disposable: a load that asks about its unsaved changes is answered YES.
  if (mode === 'panel') return { slot: slotOf(await panel.load(original, { discard: true })) };
  onNotice?.(`Load project ${original + 1} on the device. Waiting for it…`);
  try {
    return { slot: slotOf(await panel.waitForLoad(original, USER_RESTORE_MS)) };
  } finally {
    onNotice?.(undefined);
  }
}

export class TestProject {
  readonly report: TestProjectReport;
  private mutated = false;
  private original = -1;
  private slots: SlotEntry[] = [];
  private testSlot: number;
  private testName: string | undefined;

  private readonly deps: TestProjectDeps;
  private readonly plan: TestProjectPlan;

  constructor(deps: TestProjectDeps, plan: TestProjectPlan) {
    this.deps = deps;
    this.plan = plan;
    this.testSlot = plan.testSlot;
    this.report = { testSlot: plan.testSlot, originalSlot: -1, steps: [], restoration: { outcome: 'skipped' } };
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
    const { testSlot, unsavedConfirmed } = this.plan;
    await this.run('project-preflight', async () => {
      checkSlot(testSlot);
      if (!unsavedConfirmed)
        throw new Error('Save the current project first: unsaved changes cannot be read from the device.');
      const left = await journal.read();
      if (left) throw new Error(`A test run left project ${left.originalSlot + 1} unrestored. Restore it first.`);
      if (!(await session.remoteState()).enabled) throw new Error('Enable Remote Control on the selected target.');
      if (!(await session.modules()).some(({ name }) => name === PROJECT_MANAGER))
        throw new Error(`Load ${PROJECT_MANAGER} on the target: it brings the project service.`);
      const { current, slots } = await panel.snapshot();
      const original = slots.find((entry) => entry.slot === current);
      if (!original)
        throw new Error('The device has no saved project loaded. Save your current project in a slot first.');
      const taken = slots.find((entry) => entry.slot === testSlot);
      if (taken)
        throw new Error(`Slot ${testSlot + 1} already holds the project ${taken.name}. Choose another test slot.`);
      this.original = current;
      this.slots = slots;
      this.report.originalSlot = current;
      await panel.ensureStopped();
      return { testSlot, originalSlot: current, originalName: original.name };
    });
    await this.record('planned');
    this.mutated = true;
    await this.run('project-create-new', async () => ({ slot: slotOf(await panel.createNew()) }));
    await this.record('created');
    if (configure) await configure();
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
    const { journal, restore, onNotice } = this.deps;
    const panel = this.deps.restorePanel ?? this.deps.panel;
    try {
      await this.run('project-restore-original', () => restoreOriginal(panel, this.original, restore, onNotice));
      await journal.clear();
      this.report.restoration = { outcome: 'pass' };
    } catch (error) {
      this.report.restoration = { outcome: 'fail', error: message(error) };
    }
  }
}

/** The slot the connected device has loaded (-1: none), read by PEEK; undefined when the running firmware has no `[project_flow]` facts. */
export async function currentProjectSlot(session: DkSession, devices: Registry): Promise<number | undefined> {
  const info = await session.info();
  const profile = devices.devices.find(({ id }) => info.port === id || info.port.startsWith(id + '-'));
  const version = profile?.firmware.find((f) => info.fw_id && f.sha256.startsWith(info.fw_id))?.version;
  const facts = version ? profile?.projectFlow?.[version] : undefined;
  if (!facts) return undefined;
  return ((await session.peek(facts.currentSlotByte, 1))[0]! << 24) >> 24;
}

/**
 * Gets the original project of an interrupted run (the journal of an earlier start) loaded again on the connected device, then clears the journal. The
 * journal must belong to this unit. `restore` as in `TestProjectDeps`; `signal` cancels the wait for the user.
 */
export async function restorePendingProject(
  session: DkSession,
  devices: Registry,
  journal: TestProjectJournal,
  options: { restore: TestProjectDeps['restore']; signal?: AbortSignal; onNotice?: TestProjectDeps['onNotice'] },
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
    await restoreOriginal(panel, record.originalSlot, options.restore, options.onNotice);
    await journal.clear();
  } finally {
    await panel.close();
  }
}
