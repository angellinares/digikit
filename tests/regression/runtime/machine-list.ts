import { withViewObserver, type DkSession, type FirmwareView, type RuntimeEvent, type RuntimeEvents } from '@digi/dk-session';
import {
  confirming,
  scheduledTurns,
  emulatorRead,
  MACHINE_LIST_ROW_BYTES,
  machineListFacts,
  readMachineListState,
  type Device,
  type MachineListFacts,
  type MachineListState,
} from '@digi/test-support';
import type { Until } from './ui.ts';
import { deviceProfile } from './device-data.ts';
import { word } from './guest-access.ts';
import { stableFrameHash, type Rt } from './panel-waits.ts';
import { pollEmulated } from './waits.ts';

/**
 * Panel navigation that waits on the firmware's view stack instead of time: the steps of a test that picks a machine in the machine list (the SRC or SYN page chooser) or
 * lands on a page before it turns a knob. Everything device-specific is the device file's `[ui.machine_list]` table (keys by name, object offsets, the list's class); the code
 * never names a device. Needs the debug module's view observer (`withViewObserver`); a device whose file has no table throws before any key is sent.
 */

/** An armed view observer: the generation of its VIEW_CHANGED events and its current snapshot. */
export interface ViewWatch {
  generation: number;
  current(): Promise<FirmwareView>;
}

/** The watch of the observer that `withViewObserver` armed (`generation` is its second callback argument). */
export function viewWatch(dk: Pick<DkSession, 'viewObserver'>, generation: number): ViewWatch {
  return {
    generation,
    async current() {
      const snapshot = (await dk.viewObserver())?.snapshot;
      if (!snapshot) throw new Error('the view observer has no snapshot');
      return snapshot;
    },
  };
}

/** VIEW_CHANGED of this watch's generation whose arguments (old view, view, old class, class) satisfy `match`. */
export function viewChanged(
  watch: Pick<ViewWatch, 'generation'>,
  match: (a: { oldView: number; view: number; oldClass: number; classId: number }) => boolean = () => true,
  withinMs = 5000,
): Until {
  return {
    event: 'VIEW_CHANGED',
    withinMs,
    match: (e: RuntimeEvent) => {
      const [oldView, view, oldClass, classId, generation] = e.args as [number, number, number, number, number];
      return generation === watch.generation && match({ oldView, view, oldClass, classId });
    },
  };
}

/** The id of the digikit row the peer picker appends (`PEER_ROW`, runtime/platform/peer-audio/src/main/picker.c), and where a MenuItem holds its id (ports/bindings/include/dk_fw_menu.h). */
const RUNTIME_ROW_ID = 0x2d;
const MENU_ITEM_ID_OFF = 4;

function factsOf(rt: Rt): MachineListFacts {
  const device = rt.session.options.device as Device;
  const facts = machineListFacts(device);
  if (!facts) throw new Error(`${device} has no [ui.machine_list] facts in its device file`);
  return facts;
}

/** The track-select key of a track: the key table's `TRIG n`, which also selects the track (n is 1 based). */
const trackKey = (track: number) => `TRIG ${track + 1}`;

/** An open machine list: its view object and the steps on it. */
export interface MachineList {
  readonly view: number;
  state(): Promise<MachineListState>;
  /** Press the cursor key `delta` times (negative: toward the top); every press must move the cursor, else the end of the list was reached and it throws. Returns the type under the cursor. */
  moveBy(delta: number): Promise<number>;
  /** Press the cursor keys toward `type` (the stock type id of the row), at most `maxSteps` presses, stepping down first and, at the end of the list, up. Throws when it is not found. */
  moveToType(type: number, maxSteps?: number): Promise<number>;
  /**
   * Walk the cursor down to the digikit row the peer picker appends as the last row (runtime/platform/peer-audio/src/main/picker.c). Every press waits until the menu cursor moved; the walk ends
   * when the cursor is on the last row. Throws when the list offers no such row.
   */
  moveToRuntimeRow(): Promise<void>;
  /** Wait until the confirm bar is up: the cursor type differs from the opening type. */
  waitConfirm(): Promise<MachineListState>;
  /** Confirm with the YES key and wait for the view to change from the list (it closes), also on the digikit row, where no type changes. Returns the type under the cursor (the stock type kept, on that row). */
  confirm(): Promise<number>;
  /** Cancel with the NO key and wait for the view to change from the list. */
  cancel(): Promise<void>;
}

/**
 * Select `track` (0 based), open the machine list and wait for the view change into the list's class, then read the list view. The firmware opens it through an
 * intermediate view (two VIEW_CHANGED events: main screen to a popup shell, then to the list), so the wait is on the list's class alone, not on the old view. The observer must be armed
 * (`withViewObserver`), and the top view must not be the list yet.
 */
export async function openMachineList(
  rt: Rt,
  watch: ViewWatch,
  track: number,
  facts: MachineListFacts = factsOf(rt),
): Promise<MachineList> {
  const read = emulatorRead(rt.session);
  const before = await watch.current();
  await rt.ui.tap(trackKey(track), { until: { drained: true } });
  await rt.ui.tap(facts.openKey, {
    held: facts.openHeld,
    until: viewChanged(watch, (c) => c.classId === facts.vptr && c.view !== before.object),
  });
  // The snapshot can still show the popup shell that precedes the list: its fields are not the list's, so read them only once the top view is the list's class.
  let top = await watch.current();
  if (top.classId !== facts.vptr)
    await rt.ui.wait({
      state: async () => (top = await watch.current()),
      done: () => top.classId === facts.vptr,
      what: 'the machine list is the top view',
      withinMs: 5000,
    });
  const { object: view } = top;
  const state = () => readMachineListState(read, facts, view);
  const word = async (address: number) => {
    const b = await read(address, 4);
    return new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(0);
  };
  const opened = await state();
  if (opened.track !== track)
    throw new Error(`the machine list edits track ${opened.track}, not the selected track ${track}`);

  const press = async (key: string): Promise<number | undefined> => {
    const { type } = await state();
    await rt.ui.tap(key, { until: { drained: true } });
    const after = (await state()).type;
    return after === type ? undefined : after;
  };
  const closed = (key: string) =>
    rt.ui.tap(key, { until: viewChanged(watch, (c) => c.oldView === view && c.view !== view) });

  const list: MachineList = {
    view,
    state,
    async moveBy(delta) {
      let type = (await state()).type;
      for (let i = 0; i < Math.abs(delta); i++) {
        const moved = await press(delta > 0 ? facts.nextKey : facts.prevKey);
        if (moved === undefined)
          throw new Error(`the cursor stopped after ${i} of ${Math.abs(delta)} presses, on type ${type}`);
        type = moved;
      }
      return type;
    },
    async moveToType(wanted, maxSteps = 64) {
      let type = (await state()).type;
      let key = facts.nextKey;
      for (let i = 0; type !== wanted; i++) {
        if (i >= maxSteps) throw new Error(`type ${wanted} is not within ${maxSteps} presses (cursor on ${type})`);
        const moved = await press(key);
        if (moved === undefined) {
          if (key === facts.prevKey) throw new Error(`type ${wanted} is not in the list (cursor stopped on ${type})`);
          key = facts.prevKey; // the end of the list: look the other way
          continue;
        }
        type = moved;
      }
      return type;
    },
    async moveToRuntimeRow() {
      const { rows } = await state();
      const begin = await word(view + facts.itemsBeginOff);
      const lastItem = await word(begin + (rows - 1) * MACHINE_LIST_ROW_BYTES);
      if (rows < 1 || (await word(lastItem + MENU_ITEM_ID_OFF)) !== RUNTIME_ROW_ID)
        throw new Error(
          `the machine list offers no digikit row (${rows} rows, the last is not item id ${RUNTIME_ROW_ID})`,
        );
      for (let at = (await state()).selected; at < rows - 1;) {
        await rt.ui.tap(facts.nextKey, { until: { drained: true } });
        let now = at;
        await rt.ui.wait({
          state: async () => (now = (await state()).selected),
          done: () => now !== at,
          what: `the menu cursor moves off row ${at} of ${rows}`,
          withinMs: 5000,
        });
        at = now;
      }
    },
    async waitConfirm() {
      let last: MachineListState | undefined;
      await rt.ui.wait({
        state: async () => (last = await state()),
        done: confirming,
        what: 'the machine list shows its confirm bar',
        withinMs: 5000,
      });
      return last!;
    },
    async confirm() {
      const { type } = await state();
      await closed(facts.confirmKey);
      return type;
    },
    async cancel() {
      await closed(facts.cancelKey);
    },
  };
  return list;
}

/**
 * Press a page key of the main screen (`SYN`, `FLTR`, ...) and wait until the screen holds still, so that a knob turn lands on the page. The page is part of the main
 * screen view, so no VIEW_CHANGED tells it apart: the wait is on the frame (two reads 100 ms of emulated time apart equal), never a fixed delay. Any view above the main
 * screen (an open list) is closed first with NO and waited for. Returns the frame hash of the page.
 */
export async function landOnPage(
  rt: Rt,
  watch: ViewWatch,
  pageKey: string,
  base: FirmwareView,
  facts: Pick<MachineListFacts, 'cancelKey'> = factsOf(rt),
): Promise<string> {
  const now = await watch.current();
  if (now.object !== base.object)
    await rt.ui.tap(facts.cancelKey, { until: viewChanged(watch, (c) => c.view === base.object) });
  await rt.ui.tap(pageKey, { until: { drained: true } });
  return stableFrameHash(rt);
}

/** The peer mailbox words (runtime/platform/peer-audio/src/wire.h `PeerAudioWire`): the last voice command (command, bank = the voice type slot, count = track) and the installed-slot bit set. */
const PEER_WIRE = { command: 0xc, bank: 0x10, count: 0x1c, voiceTypes: 0x1f4 } as const;
const PEER_VOICE_BIND = 12;

/**
 * The peer voice slot (1 .. voice types) of the type installed between two reads of the mailbox's `voiceTypes` word (bit n - 1 is set while slot n is installed). The voice commands name a slot of the
 * peer's voice arena, not the run-time machine type; MAIN's voice host hands out the slot at install, so the bit that appeared is the slot of the module just installed. Throws unless exactly one bit appeared.
 */
export function installedPeerSlot(before: number, after: number): number {
  const added = (after & ~before) >>> 0;
  if (added === 0 || (added & (added - 1)) !== 0)
    throw new Error(
      `exactly one voice slot must appear: voiceTypes 0x${(before >>> 0).toString(16)} -> 0x${(after >>> 0).toString(16)}`,
    );
  return 32 - Math.clz32(added);
}

/** Wait until the peer reports a new installed voice slot (the voiceTypes word differs from `before`, read before the install) and return that slot. */
export async function waitPeerSlot(rt: Rt, mailbox: number, before: number): Promise<number> {
  const read = async () => (await word(rt.session, mailbox + PEER_WIRE.voiceTypes)) >>> 0;
  const after = await pollEmulated(rt.session, read, (n) => (n & ~before) !== 0, {
    emulatedMs: 20_000,
    message: `the peer reports a new voice slot installed (voiceTypes was 0x${before.toString(16)})`,
  });
  return installedPeerSlot(before, after);
}

/**
 * Wait until the peer has answered a VOICE_BIND of voice `slot` (see `installedPeerSlot`) on `track` (0 based) in its mailbox at `mailbox`: the machines service's choice of the digikit row binds the lane, and
 * nothing else changes (no stock MACHINE_CHANGE, no kit type). The mailbox keeps the last command only (MAIN's per-track bound table is not in the mailbox), so this must run before the next peer command (the first note).
 */
export async function waitPeerBind(rt: Rt, mailbox: number, slot: number, track: number): Promise<void> {
  const read = async (off: number) => (await word(rt.session, mailbox + off)) >>> 0;
  let last = '';
  await pollEmulated(
    rt.session,
    async () => {
      const [command, bank, count] = [
        await read(PEER_WIRE.command),
        await read(PEER_WIRE.bank),
        await read(PEER_WIRE.count),
      ];
      last = `command ${command} slot ${bank} track ${count}`;
      return command === PEER_VOICE_BIND && bank === slot && count === track;
    },
    Boolean,
    { emulatedMs: 5000, message: () => `the peer binds slot ${slot} to track ${track + 1}; last command: ${last}` },
  );
}

/** A halfword of the MAIN-to-peer frame as MAIN holds it: knob position `position` (0 = TUNE, 1 = the first machine knob) of the voice that plays `track` (1 based; devices/*.toml [modules.frame]). */
export async function peerKnobWord(rt: Rt, device: Device, track: number, position: number): Promise<number> {
  const profile = deviceProfile(device);
  const pa = profile.adapter!.peer_audio!;
  const frame = profile.modules!.frame!;
  const at = pa.main_frame + 2 * (frame.base + frame.stride * (track - 1) + position + frame.gap * Math.floor(position / frame.group));
  return ((await word(rt.session, (at & ~3) >>> 0)) >>> ((at & 2) ? 0 : 16)) & 0xffff;
}

/**
 * Turn SHOT's SMP knob (position 1, ENC B on the SYN page) of `track` (1 based) down to the first pool entry, as a user does: the panel wire (finding 70) takes the first encoder
 * message after a page change as a display only, and the stock encoder accelerates by event rate, so one message is followed by fast downward bursts until the track's SMP frame word reads entry 0.
 */
export async function turnSmpToFirstSample(rt: Rt & { dk: DkSession }, events: RuntimeEvents, device: Device, track: number): Promise<void> {
  await withViewObserver(rt.dk, events, async (base, generation) => {
    await landOnPage(rt, viewWatch(rt.dk, generation), 'SYN', base);
  });
  const turns = scheduledTurns(rt.session, rt.clock);
  const read = () => peerKnobWord(rt, device, track, 1);
  const trace = [await read()];
  await turns.burst('ENC B', 1, -1);
  // The frame word is the stock knob value (0 .. 127 << 8) and the peer maps it onto the pool: a word below one entry step is entry 0. A burst of ten messages 20 ms apart moves it by thousands.
  for (let bursts = 0; trace.at(-1)! > 0x7f && bursts < 12; bursts++) {
    await turns.burst('ENC B', 10, -4, 20);
    trace.push(await pollEmulated(rt.session, read, (n) => n !== trace.at(-1), { emulatedMs: 1000, message: `the SMP word of track ${track} follows ENC B; trace ${trace.map((n) => n.toString(16))}` }).catch(() => read()));
  }
  if (trace.at(-1)! > 0x7f) throw new Error(`the SMP word of track ${track} did not reach entry 0: ${trace.map((n) => n.toString(16))}`);
}
