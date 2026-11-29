// The steps of the heavy-load scenario on a physical device: the samples are uploaded (only those the device lacks), then the stock project menus are driven
// (`ProjectPanel`): CREATE NEW, SAVE AS the scratch slot, LOAD another existing project and back, SAVE again, and a last LOAD of the project that was current at the start.
// Upload-then-save is the flow that stalls in the emulator; running it here shows whether the hardware stalls too. Assigning pool samples to tracks is not part of it yet.
// The test owns one scratch project, named `SCRATCH_NAME`, in a slot chosen at the start (`chooseScratch`: the last run's, else the highest empty one, or `--slot`).
// Confirm dialogs are answered only over it (`scratchPolicy`); any other current project stops the run before anything is discarded or overwritten.
import type { ConfirmPolicy, CurrentProject } from './confirm-policy.ts';
import type { HeavyStep } from './heavy-load.ts';
import type { HeavyUploadResult } from './heavy-upload.ts';
import type { ProjectPanel } from './project-panel.ts';
import { SCRATCH_NAME, chooseScratch, holdsScratch, type ScratchStore } from './scratch-slot.ts';

/** What the scenario needs of the panel: the flows and the slot table. */
export type ScenarioPanel = Pick<
  ProjectPanel,
  'snapshot' | 'quiesce' | 'createNew' | 'saveAs' | 'saveCurrent' | 'load'
>;

/** What the scenario may answer: the scratch project (in `slot`) may be discarded and overwritten, and so may the new project this run created and has not yet saved (`created`). */
export function scratchPolicy(
  slot: () => number,
  created: () => boolean,
  /** `--discard-current`: the project current at the start, whose unsaved changes may be discarded too (never overwritten). */
  startProject: () => CurrentProject | undefined = () => undefined,
  onDiscardStart: (project: CurrentProject) => void = () => undefined,
): ConfirmPolicy {
  return {
    discardIf: (project) => {
      if (holdsScratch(project, slot()) || (project.slot === -1 && created())) return true;
      const start = startProject();
      if (!start || project.slot !== start.slot || project.name !== start.name) return false;
      onDiscardStart(project);
      return true;
    },
    overwriteIf: (entry) => holdsScratch(entry, slot()),
  };
}

/** The modules the scenario drives the panel and watches the heap through. */
export const REQUIRED_MODULES = ['digikit/remote', 'digikit/debug'] as const;

/** The required modules that the device has not loaded. */
export const missingModules = (loaded: readonly { name: string }[]): string[] =>
  REQUIRED_MODULES.filter((name) => !loaded.some((m) => m.name === name));

/**
 * The project service runs only when a selected module needs it (`projectCarrier`, provision.ts): without it no PROJECT_LOADED or PROJECT_SAVED comes. Returns the sentence that
 * tells what to load, or undefined when a loaded module is a carrier. `carriers` are the library's module ids that need the service, best first.
 */
export function projectServiceProblem(
  loaded: readonly { name: string }[],
  carriers: readonly string[],
): string | undefined {
  if (carriers.some((id) => loaded.some((m) => m.name === id))) return undefined;
  if (carriers.length === 0) return 'the project service is not running and no module in the library brings it in';
  return `the project service is not running: load ${carriers[0]}, which brings it in (wb transfer install ${carriers[0]} --restart)`;
}

/** The longest a project flow may take (the panel waits up to 30 s for its event, the menus take time, and SAVE AS the scratch slot presses DOWN once per slot, each checked). */
const FLOW_MS = 180_000;
/** Upload time bound: a slow SysEx link moves about 20 KB/s; a bulk link far more. */
const UPLOAD_MIN_MS = 10 * 60_000;

export interface ScenarioDeps {
  panel: ScenarioPanel;
  upload(): Promise<HeavyUploadResult>;
  /** Bytes the upload sends, for its time bound. */
  uploadBytes: number;
  /** The device's id and its number of project slots. */
  device: string;
  slotCount: number;
  /** `--slot N`, 0-based. */
  slotOverride?: number;
  /** Where the chosen slot is kept for the next run. */
  store?: ScratchStore;
  /** `--discard-current`: unsaved changes of the project current at the start may be discarded (test devices only). */
  discardCurrent?: boolean;
  /** One line of progress. */
  log?: (line: string) => void;
}

/** Marks a stop on an unanswered discard dialog with the flag that would allow it. */
async function hintDiscardCurrent<T>(enabled: boolean, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (enabled || !(error instanceof Error) || !error.message.startsWith('The device is asking')) throw error;
    throw new Error(
      `${error.message} To discard unsaved changes of the current project on a test device, pass --discard-current.`,
    );
  }
}

/** The time one cursor step of SAVE AS may take (key, settle and the checked move). */
const STEP_MS = 1500;

/** The steps, in order. Slots are chosen when their step runs, from the table the device shows then. */
export function heavySteps(deps: ScenarioDeps): HeavyStep[] {
  const { panel } = deps;
  // what earlier steps found, for later ones
  const state = {
    original: -1,
    other: -1,
    created: false,
    scratch: -1,
    start: undefined as CurrentProject | undefined,
    discarded: [] as string[],
  };
  const policy = scratchPolicy(
    () => state.scratch,
    () => state.created,
    () => (deps.discardCurrent ? state.start : undefined),
    (project) => {
      const line = `discarding unsaved changes of slot ${project.slot + 1} '${project.name ?? ''}' (--discard-current)`;
      state.discarded.push(line);
      deps.log?.(line);
    },
  );
  const hinted = <T>(run: () => Promise<T>) => hintDiscardCurrent(deps.discardCurrent === true, run);
  // the discards since the last step, for its result
  const discards = () => (state.discarded.length > 0 ? { discarded: state.discarded.splice(0) } : {});
  return [
    {
      name: 'prepare: main screen, no late load',
      withinMs: FLOW_MS,
      async run() {
        // the scratch slot comes first (reading only): it decides what a dialog left open by an earlier run may be answered over; the panel stops otherwise
        const first = await panel.snapshot();
        state.scratch = chooseScratch({
          slots: first.slots,
          slotCount: deps.slotCount,
          device: deps.device,
          saved: deps.store?.read(),
          override: deps.slotOverride,
        });
        const startSlot = first.current;
        state.start = { slot: startSlot, name: first.slots.find((entry) => entry.slot === startSlot)?.name };
        const late = await hinted(() => panel.quiesce(policy));
        const { current, slots } = await panel.snapshot();
        const inScratchSlot = slots.find((entry) => entry.slot === state.scratch);
        // the project to come back to: the current one, unless it is the scratch project of an earlier run
        const currentName = slots.find((entry) => entry.slot === current)?.name;
        state.original = holdsScratch({ slot: current, name: currentName }, state.scratch) ? -1 : current;
        // another saved project than the current one and the scratch one, so the load switches
        const other = slots.find((entry) => entry.slot !== current && entry.slot !== state.scratch);
        if (!other) throw new Error('The device holds no saved project besides the current one and the scratch slot.');
        state.other = other.slot;
        return {
          lateLoadSlot: late ?? null,
          original: current,
          other: state.other,
          projects: slots.length,
          scratchSlot: state.scratch + 1,
          scratchHeld: inScratchSlot !== undefined,
          discardCurrent: deps.discardCurrent === true,
          ...discards(),
        };
      },
    },
    {
      name: 'upload samples',
      withinMs: Math.max(UPLOAD_MIN_MS, Math.ceil(deps.uploadBytes / 20_000) * 1000),
      run: async () => ({ ...(await deps.upload()) }),
    },
    {
      name: 'create new project',
      withinMs: FLOW_MS,
      async run() {
        await hinted(() => panel.createNew({ policy }));
        state.created = true;
        return { ...discards() };
      },
    },
    {
      name: 'save as the scratch slot',
      // the walk from the first row to the slot is one checked key per row
      get withinMs() {
        return FLOW_MS + Math.max(0, state.scratch) * STEP_MS;
      },
      async run() {
        await panel.saveAs(state.scratch, { policy });
        state.created = false;
        const saved = (await panel.snapshot()).slots.find((entry) => entry.slot === state.scratch);
        if (saved?.name !== SCRATCH_NAME)
          throw new Error(
            `The device named the saved project '${saved?.name}', not '${SCRATCH_NAME}': it is not recognised as the scratch project.`,
          );
        deps.store?.write({ device: deps.device, slot: state.scratch, name: saved.name });
        return { slot: state.scratch + 1, name: saved.name };
      },
    },
    {
      name: 'load another project',
      withinMs: FLOW_MS,
      async run() {
        await hinted(() => panel.load(state.other, { policy }));
        return { slot: state.other + 1, ...discards() };
      },
    },
    {
      name: 'load the saved project',
      withinMs: FLOW_MS,
      async run() {
        await panel.load(state.scratch, { policy });
        return { slot: state.scratch + 1 };
      },
    },
    {
      name: 'save the project again',
      withinMs: FLOW_MS,
      async run() {
        const saved = await panel.saveCurrent();
        return { slot: saved.slot + 1, name: saved.name };
      },
    },
    {
      name: 'load the original project',
      withinMs: FLOW_MS,
      async run() {
        if (state.original < 0) return { skipped: 'no project of the user was current at the start' };
        await hinted(() => panel.load(state.original, { policy }));
        return { slot: state.original + 1, ...discards() };
      },
    },
  ];
}
