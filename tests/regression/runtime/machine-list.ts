import { type DkSession, type FirmwareView, type RuntimeEvent } from '@digi/dk-session';
import {
  confirming,
  emulatorRead,
  machineListFacts,
  readMachineListState,
  type Device,
  type MachineListFacts,
  type MachineListState,
} from '@digi/test-support';
import type { Until } from './ui.ts';
import { deviceProfile, portAnchorAddress } from './device-data.ts';
import { FIRMWARE } from './devices.ts';
import { word } from './guest-access.ts';
import { stableFrameHash, type Rt } from './panel-waits.ts';

/**
 * Panel navigation that waits on the firmware's view stack instead of time: the steps of a test that picks a machine in the machine list (the SRC or SYN page chooser) or
 * lands on a page before it turns a knob. Everything device-specific is the device file's `[ui.machine_list]` table (keys by name, object offsets, the list's class); the code
 * never names a device. Needs the debug module's view observer; a device whose file has no table throws before any key is sent.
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
  /** Wait until the confirm bar is up: the cursor type differs from the opening type. */
  waitConfirm(): Promise<MachineListState>;
  /** Confirm with the YES key and wait for the view to change from the list (it closes). Returns the type under the cursor. */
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

/** A halfword of the MAIN-to-peer frame as MAIN holds it: knob position `position` (0 = TUNE, 1 = the first machine knob) of the voice that plays `track` (1 based; devices/*.toml [modules.frame]). */
export async function peerKnobWord(rt: Rt, device: Device, track: number, position: number): Promise<number> {
  const profile = deviceProfile(device);
  const pa = profile.adapter!.peer_audio!;
  const frame = profile.modules!.frame!;
  const at =
    pa.main_frame +
    2 * (frame.base + frame.stride * (track - 1) + position + frame.gap * Math.floor(position / frame.group));
  return ((await word(rt.session, (at & ~3) >>> 0)) >>> (at & 2 ? 0 : 16)) & 0xffff;
}

/**
 * The address of the sound object of `track` (1 based): `*(kit + 0x6c + 0x3c0 * t0 + 0x10)` (finding 150, 175); the kit is the active-kit getter's offset from the
 * Project, whose pointer the singleton getter reads: both addresses are decoded from the port's anchors (`move.l`/`tst.l` operand of the singleton, `addi.l` operand
 * of the getter), so no firmware address is a literal here.
 */
export async function soundObjectAddress(rt: Rt, device: Device, track: number): Promise<number> {
  const firmware = FIRMWARE[device];
  const singleton = portAnchorAddress(device, firmware, 'cf.project.fn.singleton');
  const getter = portAnchorAddress(device, firmware, 'cf.project.fn.active_kit');
  // `tst.l (abs).l` after the prologue (4e56 .... 2f0a 2f02), and `addi.l #imm,D0` after `move.l 4(SP),D0`; the halfword operands are read from aligned words
  const split = async (at: number, op: number) => {
    const [a, b] = [await word(rt.session, at), await word(rt.session, at + 4)];
    if (a >>> 16 !== op) throw new Error(`unexpected opcode 0x${(a >>> 16).toString(16)} at 0x${at.toString(16)}`);
    return (((a & 0xffff) << 16) | (b >>> 16)) >>> 0;
  };
  const holderAddr = await split(singleton + 8, 0x4ab9);
  const kitOff = await split(getter + 4, 0x0680);
  const kit = (await word(rt.session, holderAddr)) + kitOff;
  return word(rt.session, kit + 0x6c + 0x3c0 * (track - 1) + 0x10);
}

/** A sound parameter halfword of the track's sound object: `sound + 0x14 + 2 * index` (`index` is the parameter's mirror index, finding 173). */
export async function soundWord(rt: Rt, device: Device, track: number, index: number): Promise<number> {
  const at = (await soundObjectAddress(rt, device, track)) + 0x14 + 2 * index;
  return ((await word(rt.session, (at & ~3) >>> 0)) >>> (at & 2 ? 0 : 16)) & 0xffff;
}

/**
 * A knob halfword as the track's sound object stores it: `sound + 0x14 + 2 * index` (index = `mirror_base + position + gap * floor(position / group)`,
 * [modules.frame]), written by the firmware's setter and by the default fill of a machine change. The audio-side block and the frame follow it only at a trig and
 * by gliding, so this is the value to compare a default or an edit against.
 */
export async function storedKnobWord(rt: Rt, device: Device, track: number, position: number): Promise<number> {
  const frame = deviceProfile(device).modules!.frame!;
  const index = frame.mirror_base + position + frame.gap * Math.floor(position / frame.group);
  return soundWord(rt, device, track, index);
}
