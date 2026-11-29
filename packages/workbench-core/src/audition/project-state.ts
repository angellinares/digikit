// What a USB host can read of the stock project flow with `digikit/debug`: the transport, the current project slot and the slot table by PEEK, and
// the top view by the `ui.view` observer (finding 168). The addresses are the device file's `[project_flow."<version>"]`.
import {
  PollTimeout,
  ViewObserverUnsupported,
  poll,
  type DkSession,
  type DkInfoFull,
  type FirmwareView,
} from '@digi/dk-session';
import type { ProjectFlowFacts } from '../data/workbench-devices';
import { readCowString, u32 } from './cow-string.ts';

export interface SlotEntry {
  /** 0-based firmware slot. */
  slot: number;
  name: string;
}

export interface ProjectState {
  /** Both transport words are 0. */
  transportStopped(): Promise<boolean>;
  /** The current project's slot, or -1 when none is current (a new project). */
  currentSlot(): Promise<number>;
  /** The occupied slots, in slot order, with their names: the rows of the LOAD PROJECT list. */
  occupied(): Promise<SlotEntry[]>;
  /** The class word of the top view. */
  topView(): Promise<number>;
  /**
   * The kind of the project list that is on top: LOAD (occupied slots), SAVE AS (all slots) or MANAGE PROJECTS (the SAVE AS kind byte, but no callback word);
   * a byte that is none of them is reported as `other`.
   */
  listKind(): Promise<'load' | 'saveAs' | 'manage' | 'other'>;
  /** The text of the confirm dialog on top: its two lines, read by PEEK (an empty line is ''). */
  confirmText(): Promise<string>;
  /** The text of the PopupWindow on top: its lines joined by a space. */
  popupText(): Promise<string>;
  /** Releases the view observer when this state armed it. */
  close(): Promise<void>;
}

type StateSession = Pick<DkSession, 'peek' | 'clock' | 'viewObserver' | 'setViewObserver'> & {
  info(): Promise<Pick<DkInfoFull, 'port' | 'log_sink'>>;
};

const POPUP_MAX_LINES = 8;
const hexWord = (value: number) => '0x' + (value >>> 0).toString(16);

/** The slot table entries that are flagged occupied; the name is the entry's latin1 text up to its first NUL. */
export function parseSlotTable(bytes: Uint8Array, table: ProjectFlowFacts['slotTable']): SlotEntry[] {
  const out: SlotEntry[] = [];
  for (let slot = 0; slot < table.count; slot++) {
    const at = slot * table.stride;
    if (bytes[at] === 0) continue;
    const raw = bytes.subarray(at + table.nameOffset, at + table.nameOffset + table.nameLength);
    const end = raw.indexOf(0);
    out.push({ slot, name: String.fromCharCode(...(end < 0 ? raw : raw.subarray(0, end))) });
  }
  return out;
}

/** The reader on a connected session. Arms the view observer (an observer that is already armed is used as it is). */
export async function projectStateFor(session: StateSession, facts: ProjectFlowFacts): Promise<ProjectState> {
  const info = await session.info();
  const label = info.port;
  if (!info.log_sink) throw new ViewObserverUnsupported(label, 'digikit/debug is not loaded');
  const found = await session.viewObserver();
  if (!found?.supported)
    throw new ViewObserverUnsupported(
      label,
      found ? 'no view stack is mapped for this firmware' : 'update digikit/debug',
    );
  let generation = found.enabled ? 0 : (await session.setViewObserver(true)).generation;
  const topSnapshot = async (): Promise<FirmwareView> => {
    const snapshot = (await session.viewObserver())?.snapshot;
    if (!snapshot) throw new Error(`${label} did not publish a UI view snapshot`);
    return snapshot;
  };
  const topView = async (): Promise<number> => (await topSnapshot()).classId;
  /** A std::string member of the object: a pointer at `offset`, read as a copy-on-write string. */
  const text = async (object: number, offset: number): Promise<string> =>
    readCowString(session, u32(await session.peek(object + offset, 4)));
  try {
    await poll(
      session.clock,
      async (): Promise<FirmwareView | undefined> => (await session.viewObserver())?.snapshot,
      Boolean,
      {
        withinMs: 2000,
        message: `${label} did not publish an initial UI view snapshot`,
      },
    );
  } catch (error) {
    if (generation && error instanceof PollTimeout) await session.setViewObserver(false).catch(() => {});
    throw error;
  }
  const { slotTable: table } = facts;
  return {
    async transportStopped() {
      for (const word of facts.transportWords) if (u32(await session.peek(word, 4)) !== 0) return false;
      return true;
    },
    async currentSlot() {
      return ((await session.peek(facts.currentSlotByte, 1))[0]! << 24) >> 24;
    },
    async occupied() {
      const base = u32(await session.peek(facts.mmcfsPointer, 4));
      return parseSlotTable(await session.peek(base + table.offset, table.count * table.stride), table);
    },
    topView,
    async listKind() {
      const { object } = await topSnapshot();
      const kind = (await session.peek(object + facts.listKind.offset, 1))[0];
      if (kind !== facts.listKind.load && kind !== facts.listKind.saveAs) return 'other';
      // MANAGE PROJECTS is built without a load or save callback: its callback word is 0
      if (u32(await session.peek(object + facts.listKind.callbackOffset, 4)) === 0) return 'manage';
      return kind === facts.listKind.load ? 'load' : 'saveAs';
    },
    async confirmText() {
      const { object } = await topSnapshot();
      const lines = [await text(object, facts.confirmText.line1), await text(object, facts.confirmText.line2)];
      return lines.filter(Boolean).join(' ');
    },
    async popupText() {
      const { object } = await topSnapshot();
      const begin = u32(await session.peek(object + facts.popupText.linesBegin, 4));
      const end = u32(await session.peek(object + facts.popupText.linesEnd, 4));
      const count = (end - begin) / 4;
      if (!begin || !Number.isInteger(count) || count < 0 || count > POPUP_MAX_LINES)
        throw new Error(`the popup line vector ${hexWord(begin)}..${hexWord(end)} is not readable`);
      const pointers = count ? await session.peek(begin, count * 4) : new Uint8Array();
      const lines: string[] = [];
      for (let i = 0; i < count; i++)
        lines.push(await readCowString(session, u32(pointers.subarray(i * 4, i * 4 + 4))));
      return lines.filter(Boolean).join(' ');
    },
    async close() {
      if (!generation) return;
      const mine = generation;
      generation = 0;
      if ((await session.viewObserver())?.generation === mine) await session.setViewObserver(false);
    },
  };
}
