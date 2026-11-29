// The steps of the heavy-load scenario on a physical device: the samples are uploaded, then the stock project menus are driven (`ProjectPanel`): CREATE NEW,
// SAVE AS a free slot, LOAD another existing project and back, SAVE again, and a last LOAD of the project that was current at the start. Upload-then-save is the
// flow that stalls in the emulator; running it here shows whether the hardware stalls too. Assigning pool samples to tracks is not part of it yet.
import type { HeavyStep } from './heavy-load.ts';
import type { HeavyUploadResult } from './heavy-upload.ts';
import type { ProjectPanel } from './project-panel.ts';

/** What the scenario needs of the panel: the flows and the slot table. */
export type ScenarioPanel = Pick<
  ProjectPanel,
  'snapshot' | 'quiesce' | 'createNew' | 'saveAs' | 'saveCurrent' | 'load'
>;

/** The modules the scenario drives the panel and watches the heap through. */
export const REQUIRED_MODULES = ['digikit/remote', 'digikit/debug'] as const;

/** The required modules that the device has not loaded. */
export const missingModules = (loaded: readonly { name: string }[]): string[] =>
  REQUIRED_MODULES.filter((name) => !loaded.some((m) => m.name === name));

export const PROJECT_SLOTS = 128;
/** The longest a project flow may take (the panel waits up to 30 s for its event, and the menus take time). */
const FLOW_MS = 90_000;
/** Upload time bound: a slow SysEx link moves about 20 KB/s; a bulk link far more. */
const UPLOAD_MIN_MS = 10 * 60_000;

export interface ScenarioDeps {
  panel: ScenarioPanel;
  upload(): Promise<HeavyUploadResult>;
  /** Bytes the upload sends, for its time bound. */
  uploadBytes: number;
  /** `SAVE AS` slot: the highest slot the table shows free, read when the step runs. */
  freeSlot?: number;
}

/** The highest 0-based slot of the table that is free, or undefined when all are taken. */
export function highestFreeSlot(occupied: readonly { slot: number }[]): number | undefined {
  const taken = new Set(occupied.map((entry) => entry.slot));
  for (let slot = PROJECT_SLOTS - 1; slot >= 0; slot--) if (!taken.has(slot)) return slot;
  return undefined;
}

/** The steps, in order. Slots are chosen when their step runs, from the table the device shows then. */
export function heavySteps(deps: ScenarioDeps): HeavyStep[] {
  const { panel } = deps;
  // what earlier steps found, for later ones
  const state: { original: number; other: number; saved: number } = { original: -1, other: -1, saved: -1 };
  return [
    {
      name: 'prepare: main screen, no late load',
      withinMs: FLOW_MS,
      async run() {
        const late = await panel.quiesce();
        const { current, slots } = await panel.snapshot();
        state.original = current;
        if (slots.length === 0) throw new Error('The device holds no saved project to load.');
        // another project than the current one when there is one, so the load switches
        state.other = (slots.find((entry) => entry.slot !== current) ?? slots[0]!).slot;
        return { lateLoadSlot: late ?? null, original: current, other: state.other, projects: slots.length };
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
        await panel.createNew();
        return {};
      },
    },
    {
      name: 'save as free slot',
      withinMs: FLOW_MS,
      async run() {
        const slot = deps.freeSlot ?? highestFreeSlot((await panel.snapshot()).slots);
        if (slot === undefined) throw new Error('No free project slot to save into.');
        await panel.saveAs(slot);
        state.saved = slot;
        return { slot: slot + 1 };
      },
    },
    {
      name: 'load another project',
      withinMs: FLOW_MS,
      async run() {
        await panel.load(state.other);
        return { slot: state.other + 1 };
      },
    },
    {
      name: 'load the saved project',
      withinMs: FLOW_MS,
      async run() {
        await panel.load(state.saved);
        return { slot: state.saved + 1 };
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
        if (state.original < 0) return { skipped: 'no project was current at the start' };
        await panel.load(state.original);
        return { slot: state.original + 1 };
      },
    },
  ];
}
