import type { Device } from './firmware-inputs.ts';
import { deviceFile, num } from './boot-window.ts';
import type { ReadMemory } from './guest-memory.ts';

/** The machine list view (the chooser of the SYN page) as a device file gives it: `[ui.machine_list]`. Offsets are in the view object; keys are names of the device's key table. */
export interface MachineListFacts {
  /** The stored vtable pointer of the list view: the `classId` of its `FirmwareView`. */
  vptr: number;
  /** The type of the row under the cursor. */
  typeOff: number;
  /** The type when the list opened; the confirm bar shows while the cursor type differs from it. */
  openTypeOff: number;
  /** The track the list edits (0 based). */
  trackOff: number;
  /** The menu cursor: the index of the row under it (rows are `ROW_BYTES` apart from `itemsBeginOff`). */
  selectedOff: number;
  /** The item vector's begin and end pointers. */
  itemsBeginOff: number;
  itemsEndOff: number;
  openKey: string;
  /** The key held while `openKey` is tapped; undefined when none. */
  openHeld?: string;
  prevKey: string;
  nextKey: string;
  confirmKey: string;
  cancelKey: string;
}

/** What the list view holds now. */
export interface MachineListState {
  type: number;
  openType: number;
  track: number;
  /** The menu cursor (row index) and the number of rows of the list. */
  selected: number;
  rows: number;
}

/** Bytes of one row of the list's item vector (a shared_ptr). */
export const MACHINE_LIST_ROW_BYTES = 8;

const name = (table: Record<string, unknown>, key: string, where: string): string => {
  const v = table[key];
  if (typeof v !== 'string' || v === '') throw new Error(`${where}: ${key} must be a key name`);
  return v;
};

/** The facts from a parsed device file; undefined when it has no `[ui.machine_list]` table. */
export function machineListFactsOf(
  file: { ui?: Record<string, unknown> },
  where = 'device file',
): MachineListFacts | undefined {
  const t = file.ui?.machine_list as Record<string, unknown> | undefined;
  if (!t) return undefined;
  const w = `${where} [ui.machine_list]`;
  return {
    vptr: num(t, 'vptr', w),
    typeOff: num(t, 'type_off', w),
    openTypeOff: num(t, 'open_type_off', w),
    trackOff: num(t, 'track_off', w),
    selectedOff: num(t, 'selected_off', w),
    itemsBeginOff: num(t, 'items_begin_off', w),
    itemsEndOff: num(t, 'items_end_off', w),
    openKey: name(t, 'open_key', w),
    openHeld: t.open_held === undefined ? undefined : name(t, 'open_held', w),
    prevKey: name(t, 'prev_key', w),
    nextKey: name(t, 'next_key', w),
    confirmKey: name(t, 'confirm_key', w),
    cancelKey: name(t, 'cancel_key', w),
  };
}

const cache = new Map<Device, MachineListFacts | undefined>();

/** The machine list facts of `device`; undefined: its device file does not give them. */
export function machineListFacts(device: Device): MachineListFacts | undefined {
  if (!cache.has(device)) {
    const { name: file, file: parsed } = deviceFile(device);
    cache.set(device, machineListFactsOf(parsed, file));
  }
  return cache.get(device);
}

/** Read the list view object at `view` (a signed 32-bit value is what the firmware stores; the type of an empty row reads as -1; `rows` is the item vector's length). */
export async function readMachineListState(
  read: ReadMemory,
  facts: MachineListFacts,
  view: number,
): Promise<MachineListState> {
  const word = async (off: number) => {
    const b = await read(view + off, 4);
    return new DataView(b.buffer, b.byteOffset, b.byteLength).getInt32(0);
  };
  return {
    type: await word(facts.typeOff),
    openType: await word(facts.openTypeOff),
    track: await word(facts.trackOff),
    selected: await word(facts.selectedOff),
    rows: ((await word(facts.itemsEndOff)) - (await word(facts.itemsBeginOff))) / MACHINE_LIST_ROW_BYTES,
  };
}

/** The confirm bar is up (a YES commits a new type): the cursor is on a type other than the one the list opened with. */
export const confirming = (s: MachineListState): boolean => s.type !== s.openType;
