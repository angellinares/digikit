// What a flow may answer on the stock confirm dialogs (finding 168), decided by its caller from what the device shows: the panel's default is to answer nothing.
import type { SlotEntry } from './project-state.ts';

/** The current project as the device shows it: its slot (-1 for a new, unsaved one) and, for a saved one, its name in the slot table. */
export interface CurrentProject {
  slot: number;
  name?: string;
}

export interface ConfirmPolicy {
  /** The current project may be thrown away: "SAVE '<name>' BEFORE LOADING?" is answered NO, which opens "ANY CHANGES WILL BE LOST. PROCEED WITH LOADING?", answered YES. */
  discardIf(project: CurrentProject): boolean;
  /** SAVE AS may replace the project in this occupied slot ("OVERWRITE '<name>'?" is answered YES; without this, nothing is pressed and the flow stops). */
  overwriteIf?(entry: SlotEntry): boolean;
}

/** The policy of a project this run created and never saved: only the slot byte -1 may be discarded. */
export const DISCARD_NEW: ConfirmPolicy = { discardIf: (project) => project.slot === -1 };
