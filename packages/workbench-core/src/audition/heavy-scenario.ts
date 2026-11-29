// The steps of the heavy-load scenario on a physical device: the samples are uploaded (only those the device lacks), then the stock project menus are driven
// (`ProjectPanel`): CREATE NEW, SAVE AS the scratch slot, LOAD another existing project and back, SAVE again, and a last LOAD of the project that was current at the start.
// Upload-then-save is the flow that stalls in the emulator; running it here shows whether the hardware stalls too. Assigning pool samples to tracks is not part of it yet.
// The test owns one scratch project: slot `SCRATCH.slot`, named `SCRATCH.name`. Confirm dialogs are answered only over it (`scratchPolicy`); any other current project, or a
// foreign project in the scratch slot, stops the run before anything is discarded or overwritten.
import type { ConfirmPolicy } from './confirm-policy.ts';
import type { HeavyStep } from './heavy-load.ts';
import type { HeavyUploadResult } from './heavy-upload.ts';
import type { ProjectPanel } from './project-panel.ts';

/** What the scenario needs of the panel: the flows and the slot table. */
export type ScenarioPanel = Pick<
  ProjectPanel,
  'snapshot' | 'quiesce' | 'createNew' | 'saveAs' | 'saveCurrent' | 'load'
>;

/**
 * The scratch project, the only one this test may discard or overwrite: 0-based slot 127 (slot 128 on the device) and the name the name editor gives a new project
 * (it is not typed: the name is read from the slot table after SAVE AS, and the step fails when the device named it otherwise).
 */
export const SCRATCH = { slot: 127, name: 'NEW PROJECT' } as const;

/** The project in the slot table or current is the scratch project. */
export const isScratch = (project: { slot: number; name?: string }): boolean =>
  project.slot === SCRATCH.slot && project.name === SCRATCH.name;

/** What the scenario may answer: the scratch project may be discarded and overwritten, and so may the new project this run created and has not yet saved (`created`). */
export function scratchPolicy(created: () => boolean): ConfirmPolicy {
  return {
    discardIf: (project) => isScratch(project) || (project.slot === -1 && created()),
    overwriteIf: (entry) => isScratch(entry),
  };
}

/** The modules the scenario drives the panel and watches the heap through. */
export const REQUIRED_MODULES = ['digikit/remote', 'digikit/debug'] as const;

/** The required modules that the device has not loaded. */
export const missingModules = (loaded: readonly { name: string }[]): string[] =>
  REQUIRED_MODULES.filter((name) => !loaded.some((m) => m.name === name));

/** The longest a project flow may take (the panel waits up to 30 s for its event, the menus take time, and SAVE AS the scratch slot presses DOWN once per slot, each checked). */
const FLOW_MS = 180_000;
/** Upload time bound: a slow SysEx link moves about 20 KB/s; a bulk link far more. */
const UPLOAD_MIN_MS = 10 * 60_000;

export interface ScenarioDeps {
  panel: ScenarioPanel;
  upload(): Promise<HeavyUploadResult>;
  /** Bytes the upload sends, for its time bound. */
  uploadBytes: number;
}

/** The steps, in order. Slots are chosen when their step runs, from the table the device shows then. */
export function heavySteps(deps: ScenarioDeps): HeavyStep[] {
  const { panel } = deps;
  // what earlier steps found, for later ones
  const state = { original: -1, other: -1, created: false };
  const policy = scratchPolicy(() => state.created);
  return [
    {
      name: 'prepare: main screen, no late load',
      withinMs: FLOW_MS,
      async run() {
        // a dialog left open by an earlier run is resolved only over the scratch project; the panel stops otherwise
        const late = await panel.quiesce(policy);
        const { current, slots } = await panel.snapshot();
        const inScratchSlot = slots.find((entry) => entry.slot === SCRATCH.slot);
        if (inScratchSlot && !isScratch(inScratchSlot))
          throw new Error(
            `Slot ${SCRATCH.slot + 1} holds '${inScratchSlot.name}', not the test's scratch project '${SCRATCH.name}'. Nothing was pressed.`,
          );
        // the project to come back to: the current one, unless it is the scratch project of an earlier run
        const currentName = slots.find((entry) => entry.slot === current)?.name;
        state.original = isScratch({ slot: current, name: currentName }) ? -1 : current;
        // another saved project than the current one and the scratch one, so the load switches
        const other = slots.find((entry) => entry.slot !== current && entry.slot !== SCRATCH.slot);
        if (!other) throw new Error('The device holds no saved project besides the current one and the scratch slot.');
        state.other = other.slot;
        return {
          lateLoadSlot: late ?? null,
          original: current,
          other: state.other,
          projects: slots.length,
          scratchSlot: SCRATCH.slot + 1,
          scratchHeld: inScratchSlot !== undefined,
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
        await panel.createNew({ policy });
        state.created = true;
        return {};
      },
    },
    {
      name: 'save as the scratch slot',
      withinMs: FLOW_MS,
      async run() {
        await panel.saveAs(SCRATCH.slot, { policy });
        state.created = false;
        const saved = (await panel.snapshot()).slots.find((entry) => entry.slot === SCRATCH.slot);
        if (saved?.name !== SCRATCH.name)
          throw new Error(
            `The device named the saved project '${saved?.name}', not '${SCRATCH.name}': it is not recognised as the scratch project.`,
          );
        return { slot: SCRATCH.slot + 1, name: saved.name };
      },
    },
    {
      name: 'load another project',
      withinMs: FLOW_MS,
      async run() {
        await panel.load(state.other, { policy });
        return { slot: state.other + 1 };
      },
    },
    {
      name: 'load the saved project',
      withinMs: FLOW_MS,
      async run() {
        await panel.load(SCRATCH.slot, { policy });
        return { slot: SCRATCH.slot + 1 };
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
        await panel.load(state.original, { policy });
        return { slot: state.original + 1 };
      },
    },
  ];
}
