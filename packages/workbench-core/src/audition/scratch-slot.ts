// The choice of the heavy-load test's scratch slot: the one project slot the test may discard and overwrite. It is never a fixed number, because the user's own
// projects may sit in any slot. A previous run's slot is reused while it still holds the scratch project; otherwise the highest empty slot within reach is taken.
import type { SlotEntry } from './project-state.ts';

/** The name the name editor gives a new project (it is not typed: the name is read from the slot table after SAVE AS). */
export const SCRATCH_NAME = 'NEW PROJECT';

/** What a run leaves for the next one (`out/runs/heavy-load/scratch.json`): the slot (0-based) and the name read back from the slot table. */
export interface ScratchRecord {
  device: string;
  slot: number;
  name: string;
}

/** Where the record is kept. */
export interface ScratchStore {
  read(): ScratchRecord | undefined;
  write(record: ScratchRecord): void;
}

/**
 * SAVE AS steps the cursor down one row per key from the first row (a new project has no current row), each key checked. The highest slot that an automatic choice
 * may take, so that the walk fits the flow's time bound; a farther slot is for `--slot`, which the walk's bound follows.
 */
export const MAX_AUTO_SLOT = 100;

export interface ScratchChoiceInput {
  slots: readonly SlotEntry[];
  /** The number of slots the device has. */
  slotCount: number;
  device: string;
  saved?: ScratchRecord;
  /** `--slot N`, 0-based. */
  override?: number;
}

/** A slot holds the scratch project: that slot, with that name. */
export const holdsScratch = (entry: { slot: number; name?: string } | undefined, slot: number): boolean =>
  entry !== undefined && entry.slot === slot && entry.name === SCRATCH_NAME;

/** The 0-based scratch slot, or an error that says what to do. Nothing is pressed here. */
export function chooseScratch({ slots, slotCount, device, saved, override }: ScratchChoiceInput): number {
  const at = (slot: number) => slots.find((entry) => entry.slot === slot);
  if (override !== undefined) {
    if (!Number.isInteger(override) || override < 0 || override >= slotCount)
      throw new Error(`--slot ${override + 1} is not a slot of this device (1 to ${slotCount}).`);
    const held = at(override);
    if (held && !holdsScratch(held, override))
      throw new Error(
        `Slot ${override + 1} holds '${held.name}', not the test's scratch project '${SCRATCH_NAME}'. Pick an empty slot with --slot. Nothing was pressed.`,
      );
    return override;
  }
  if (saved && saved.device === device && saved.name === SCRATCH_NAME && holdsScratch(at(saved.slot), saved.slot))
    return saved.slot;
  for (let slot = Math.min(MAX_AUTO_SLOT, slotCount - 1); slot >= 0; slot--) if (!at(slot)) return slot;
  const free = Array.from({ length: slotCount }, (_, slot) => slot).filter((slot) => !at(slot));
  if (free.length === 0)
    throw new Error('Every project slot is in use: free one on the device, then rerun. Nothing was pressed.');
  throw new Error(
    `No empty slot up to ${MAX_AUTO_SLOT + 1}: SAVE AS would walk too far. Empty slots start at ${free[0]! + 1}; pass --slot N for one of them. Nothing was pressed.`,
  );
}
