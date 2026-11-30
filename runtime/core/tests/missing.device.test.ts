import path from 'node:path';
import { type Device, pollUntil, waitClock, word } from '@digi/test-support';
import { expect } from 'vitest';
import { LOG_KIND } from '@digi/dk-session/gen_proto';
import type { TestRuntime } from '@digi/regression/test-runtime.ts';
import { liveArtifacts, record } from '@digi/regression/runtime/artifacts.ts';
import { captureNote } from '@digi/regression/runtime/note-capture.ts';
import { frames } from '@digi/regression/runtime/dsp-state.ts';
import { pickSine } from '@digi/regression/runtime/panel-waits.ts';
import { readFloatWav } from '@digi/regression/runtime/pcm-files.ts';
import { DEBUG_MODULE } from '@digi/regression/runtime/debug-module.ts';
import { moduleStorePath } from '@digi/regression/runtime/module-artifact.ts';
import { sendCc, sendNote, sendNoteOff } from '@digi/regression/runtime/midi.ts';
import { TRACK_OBJ_WORD } from '@digi/regression/runtime/project-kit.ts';
import { runtimeTests } from '@digi/regression/runtime/runtime-tests.ts';
import { bootInfo } from '@digi/regression/runtime/guest-mailbox.ts';
import { planSymbol, prepareRuntimePlan, type RuntimePlan } from '@digi/regression/runtime/runtime-plan.ts';
import { cliInstall, transferCommand } from '@digi/regression/runtime/transfer-cli.ts';

/**
 * An absent machine module reads MISSING and plays silence (docs/plans/extension-model.md E5d), on both devices. The machine is `test/sine` (the machine the other live tests use;
 * the plan names the pluck machine, whose pitch report needs the sample pool: the sine has the same row lifecycle).
 *
 * Before the unload the machine is in the selection list (its row has a list name). `UNLOAD` of the machine with the module outside the saved selection:
 * - the machine row's short name (the text the track label draws) is `MISS`, and the machine is not in the selection list (the row's list name is the empty string);
 * - a note on the track renders digital silence: the peak over the held note is below 1e-4 (the placeholder voice row: DT2 through the disabled word, DN2 through the row's own number
 *   that no engine has), against the audible note before the unload;
 * - `LOAD` of it again: the short name is the machine's own, the note plays at the level it had (at least half), and the kit's stored knob bytes of track 1 (the sound array, DT2:
 *   `+0x14`, 0x8c bytes of the track object) are the bytes before the unload: the unload and the load wrote nothing to the track.
 *
 * Boot path: the machines service is a provider that loads only when a selected module needs it, so a boot with the debug module alone loads no machines service, reads no
 * sticky map and writes no row. The boot path therefore runs with a second machine module (`test/native-page`) selected beside the debug module: the machines service loads, the
 * number of `test/sine` is still in the map (the map keeps the numbers of modules that are not selected) and no module has it. After the restart, once the loads of the boot are over,
 * the service parks it, so the row's short name reads `MISS` (waited on firmware state) and the log holds no `MACHINE_TYPE_EVICTED` error (no number was left without a row). The
 * silence of that row is the unit test of the service and the rig case (a track cannot hold the type after a restart without a saved project). Then a live load of `test/sine`
 * takes the parked row back and the machine is its own again (a restart before the stable period ends would start a safe boot, so the test does not restart twice).
 *
 * Also replaces `live.device.test.ts` (deleted), in the same boot: its "a plain unload leaves a gap row that plays the first stock machine" assertions, its note held over an unload (here the key stays down over the
 * unload, and a new note follows in the same capture), its `wb transfer load` / `unload` events, and the bookkeeping of a live load and unload that only the firmware shows. After every job: the result and `unloaded` flag,
 * no new boot (the epoch), the voice rows in use are the rows the module masks name, no `TABLE_BAD`; for the machine LOADS says UNLOADED then ACTIVE at the index it had, MODULES omits then lists it, the file stays on the card,
 * the machine type and voice row are those of the boot, the pitch (within 1%) and level (above half) after the load are those before, and the capacity in use is as at the start. A code-only module (`test/c-demo`, no service) is
 * loaded outside the boot selection at a new index, unloaded and loaded again at the same index first.
 *
 * Written, not run (docs/plans/extension-model.md, "Device proof").
 */
const MIDI_CHANNEL = 1;
const AMP_CC = { dt2: { hold: 80, decay: 81 }, dn2: { hold: 85, decay: 86 } } as const;
const SEND_CC = { dt2: [84, 85, 12], dn2: [30, 31, 29] } as const;
/** Where the kit's stored knob bytes of track 1 can be read (the sound array, finding 02): only the Digitakt II track object is mapped in the tests. */
const KNOB_BYTES: Partial<Record<Device, { at: number; words: number }>> = { dt2: { at: TRACK_OBJ_WORD + 0x14, words: 0x8c / 4 } };
/** A second machine module that keeps the machines service loaded while `test/sine` is not selected. */
const OTHER_ID = 'test/native-page';
const NOTE = 57;
const CAPTURE_BLOCKS = 4000;
const SILENT = 1e-4;
/** A module that needs no service and builds no menu (`init` logs one line; no builder call, no menu, no DSP part). */
const SHAPE_ID = 'test/c-demo';

/** The NUL-terminated string at `addr`, read by words. */
async function cstr(rt: TestRuntime, addr: number): Promise<string> {
  const out: number[] = [];
  for (let k = 0; k < 40; k += 4) {
    const w = await word(rt.session, addr + k);
    out.push(w >>> 24, (w >>> 16) & 255, (w >>> 8) & 255, w & 255);
    if (out.includes(0)) break;
  }
  const end = out.indexOf(0);
  return Buffer.from(end < 0 ? out : out.slice(0, end)).toString('latin1');
}

/** Row layout from `rows_info` (words: M_ROWS 3, M_ROW_SIZE 4, M_FIRST 5, O_NAME 18, O_SNAME 19, EMPTY 29): the machine row of `type`. */
const INFO = { rows: 3, size: 4, first: 5, name: 18, sname: 19, empty: 29 } as const;

async function machineRow(rt: TestRuntime, plan: RuntimePlan, type: number) {
  const info = planSymbol(plan, 'rows_info');
  const w = (i: number) => word(rt.session, info + 4 * i);
  const row = (await w(INFO.rows)) + ((await w(INFO.size)) * (type - (await w(INFO.first))));
  return { row, name: await w(INFO.name), sname: await w(INFO.sname), empty: await w(INFO.empty) };
}

/** The short name of the machine row of `type` (the text the page and the track label draw). */
async function shortName(rt: TestRuntime, plan: RuntimePlan, type: number): Promise<string> {
  const r = await machineRow(rt, plan, type);
  return cstr(rt, await word(rt.session, r.row + r.sname));
}

/** Whether the machine row of `type` has a list name (the selection list shows it). */
async function listed(rt: TestRuntime, plan: RuntimePlan, type: number): Promise<boolean> {
  const r = await machineRow(rt, plan, type);
  return (await word(rt.session, r.row + r.name)) !== r.empty;
}

/** Upward zero crossings of the left channel (the samples are interleaved stereo): the frequency over the span between the first and the last. */
function crossingsHz(xs: Float32Array, rate: number): number {
  const at: number[] = [];
  for (let i = 1; i < xs.length; i++) if (xs[i - 1]! < 0 && xs[i]! >= 0) at.push(i);
  if (at.length < 3) throw new Error(`fewer than two periods in ${xs.length} samples`);
  return (rate * (at.length - 1)) / (at.at(-1)! - at[0]!);
}

/** A note held for 600 emulated ms with the PCM captured over `CAPTURE_BLOCKS` blocks; the peak and the pitch (Hz of the left channel) over blocks 250 .. 700 after the trigger. */
async function notePitch(rt: TestRuntime, artifacts: string, tag: string): Promise<{ peak: number; hz: number }> {
  const file = path.join(artifacts, `${tag}.wav`);
  const trigger = (await frames(rt.session)) + 300;
  await captureNote(rt.session, {
    file,
    trigger,
    tag,
    length: CAPTURE_BLOCKS,
    noPress: true,
    during: async () => {
      await sendNote(rt, MIDI_CHANNEL, NOTE, 100);
      await waitClock(rt.clock, 600);
      await sendNoteOff(rt, MIDI_CHANNEL, NOTE);
    },
  });
  const pcm = readFloatWav(file);
  const perBlock = pcm.length / CAPTURE_BLOCKS;
  const from = Math.floor(250 * perBlock);
  const to = Math.floor(700 * perBlock);
  let peak = 0;
  for (let i = from; i < to; i++) peak = Math.max(peak, Math.abs(pcm[i]!));
  const left = new Float32Array(Math.floor((to - from) / 2));
  for (let i = 0; i < left.length; i++) left[i] = pcm[from + 2 * i]!;
  return { peak, hz: crossingsHz(left, 48_000) };
}

const moduleRows = async (rt: TestRuntime) => (await rt.dk.modules()).filter((m) => m.name !== DEBUG_MODULE);
const moduleNames = async (rt: TestRuntime) => (await moduleRows(rt)).map((m) => m.name).sort();
const popcount = (n: number) => n.toString(2).replaceAll('0', '').length;

const epochOf = async (rt: TestRuntime): Promise<number> => {
  const e = (await rt.session.status()).epoch;
  if (typeof e !== 'number') throw new Error('daemon status must report a numeric epoch');
  return e;
};

/** The state of one module in LOADS, by file name. */
const loadsEntry = async (rt: TestRuntime, modulePath: string) => (await rt.dk.loadStates()).find((m) => m.name === modulePath.split('/').at(-1));

/** What every finished job leaves (only the firmware shows it): the job's result and `unloaded` flag, no new boot (the epoch), the voice rows in use are the rows the module masks name (a MISSING placeholder row is no row in use) and no table check failed. */
async function expectJobLeftNothing(rt: TestRuntime, why: string, epoch: number, want: { result: number; unloaded: boolean }): Promise<void> {
  const st = await rt.dk.reloadState();
  expect({ result: st.result, unloaded: st.unloaded }, `${why}: RELOAD_STATE`).toEqual(want);
  expect(await epochOf(rt), `${why}: a boot happened`).toBe(epoch);
  const [cap, mods] = [await rt.dk.capacity(), await moduleRows(rt)];
  const named = mods.reduce((n, m) => n + popcount(m.rows), 0);
  expect(cap['VOICE_ROWS']?.used, `${why}: voice rows in use (the row masks of the modules name ${named}; a placeholder is not counted)`).toBe(named);
  expect((await rt.dk.readLog()).filter((e) => e.kind === LOG_KIND.TABLE_BAD), `${why}: a table check failed`).toEqual([]);
}

const CAPACITY_KINDS = ['MODULES', 'MACHINE_ROWS', 'VOICE_ROWS', 'PARAM_ROWS', 'DSP_AREA', 'ARENA'];

/**
 * A code-only module (`test/c-demo`: no service, no menu, no DSP part) on the card and outside the boot selection: `wb transfer load` loads it at a new selection index, LOADS says ACTIVE,
 * MODULES lists it; `unload` takes it down (LOADS says UNLOADED at the same index, its file stays on the card); `load` again gives the same index; the capacity is as it was.
 */
async function expectLiveCodeOnly(rt: TestRuntime, artifacts: string, shapePath: string, epoch: number, start: Awaited<ReturnType<TestRuntime['dk']['capacity']>>): Promise<void> {
  await transferCommand(rt.session, ['install', SHAPE_ID], path.join(artifacts, 'install-shape.log'), 300_000);
  const before = (await rt.dk.loadStates()).length;
  const names = await moduleNames(rt);
  const events = await transferCommand(rt.session, ['load', shapePath], path.join(artifacts, 'cli-load-shape.log'), 120_000);
  expect(events.at(-1), '(code-only) wb transfer load: the done event lists the path').toMatchObject({ event: 'done', op: 'load', done: [shapePath] });
  await expectJobLeftNothing(rt, '(code-only) load', epoch, { result: 0, unloaded: false });
  const shape = await loadsEntry(rt, shapePath);
  expect(shape?.state, '(code-only) LOADS says ACTIVE').toBe('ACTIVE');
  expect(shape?.index, '(code-only) the load took a new selection index').toBe(before);
  expect(await moduleNames(rt), '(code-only) MODULES lists it').toEqual([...names, SHAPE_ID].sort());

  const gone = await transferCommand(rt.session, ['unload', shapePath], path.join(artifacts, 'cli-unload-shape.log'), 120_000);
  expect(gone.at(-1), '(code-only) wb transfer unload').toMatchObject({ event: 'done', op: 'unload', done: [shapePath] });
  await expectJobLeftNothing(rt, '(code-only) unload', epoch, { result: 0, unloaded: true });
  expect(await moduleNames(rt), '(code-only) after the unload MODULES does not list it').toEqual(names);
  const unloaded = await loadsEntry(rt, shapePath);
  expect({ state: unloaded?.state, index: unloaded?.index }, '(code-only) LOADS says UNLOADED at the same index').toEqual({ state: 'UNLOADED', index: shape?.index });
  expect((await rt.dk.list()).map((e) => e.path), '(code-only) the file is still on the card').toContain(shapePath);
  expect(await rt.dk.loadAndWait(shapePath), '(code-only) load again').toEqual({ result: 0, unloaded: false });
  await expectJobLeftNothing(rt, '(code-only) load again', epoch, { result: 0, unloaded: false });
  expect(await loadsEntry(rt, shapePath), '(code-only) the same index and ACTIVE again').toMatchObject({ state: 'ACTIVE', index: shape?.index });
  expect(await rt.dk.unloadAndWait(shapePath), '(code-only) unload again').toEqual({ result: 0, unloaded: true });
  await expectJobLeftNothing(rt, '(code-only) unload again', epoch, { result: 0, unloaded: true });
  const end = await rt.dk.capacity();
  for (const kind of CAPACITY_KINDS) expect(end[kind]?.used, `(code-only) ${kind} in use is as it was before the loads`).toBe(start[kind]?.used);
}

/**
 * A note held over `UNLOAD` of the machine, then released and played again, in one capture. Returns the peaks over a window after the unload ended with the key still down (`held`; measured on one device: the output chain's tail of the sine decays 8x per 100 blocks, 2.1e-4 at 100 blocks after the end and 3e-6 at 200, so the window starts 250 blocks after it) and
 * over the new note (`fresh`). The new note starts after the release; the capture must hold both (checked).
 */
async function unloadWithNoteHeld(rt: TestRuntime, artifacts: string, sinePath: string): Promise<{ held: number; fresh: number }> {
  const file = path.join(artifacts, 'absent.wav');
  const trigger = (await frames(rt.session)) + 300;
  const mark = { end: 0 };
  await captureNote(rt.session, {
    file,
    trigger,
    tag: 'unload with a note held',
    length: CAPTURE_BLOCKS,
    noPress: true,
    during: async () => {
      await sendNote(rt, MIDI_CHANNEL, NOTE, 100);
      await waitClock(rt.clock, 400); // the note sounds before the unload starts
      const gone = await rt.dk.unloadAndWait(sinePath);
      expect(gone, 'the unload').toEqual({ result: 0, unloaded: true });
      mark.end = (await frames(rt.session)) - trigger;
      await waitClock(rt.clock, 400); // the key stays down after the unload
      await sendNoteOff(rt, MIDI_CHANNEL, NOTE);
      await sendNote(rt, MIDI_CHANNEL, NOTE, 100);
      await waitClock(rt.clock, 600);
      await sendNoteOff(rt, MIDI_CHANNEL, NOTE);
    },
  });
  const pcm = readFloatWav(file);
  const perBlock = pcm.length / CAPTURE_BLOCKS;
  const peak = (a: number, b: number) => {
    expect(b, `the window ${a}..${b} lies inside the capture of ${CAPTURE_BLOCKS} blocks`).toBeLessThanOrEqual(CAPTURE_BLOCKS);
    let p = 0;
    for (let i = Math.floor(a * perBlock); i < Math.floor(b * perBlock); i++) p = Math.max(p, Math.abs(pcm[i]!));
    return p;
  };
  // 1500 blocks a second: the key is held 600 blocks after the unload, the new note starts after that
  return { held: peak(mark.end + 250, mark.end + 550), fresh: peak(mark.end + 700, mark.end + 1100) };
}

async function trackWords(rt: TestRuntime, device: Device): Promise<number[] | undefined> {
  const where = KNOB_BYTES[device];
  if (!where) return undefined;
  return Promise.all(Array.from({ length: where.words }, (_, i) => word(rt.session, where.at + 4 * i)));
}

async function expectMissingAndSilent(rt: TestRuntime): Promise<void> {
  const device = rt.session.options.device as Device;
  const artifacts = liveArtifacts(rt.session, 'missing');
  const sinePath = moduleStorePath(device as 'dt2' | 'dn2', 'test/sine');
  await cliInstall(rt.session, 'test/sine', artifacts, 300_000, [DEBUG_MODULE]);
  const plan = await prepareRuntimePlan(rt.session, artifacts, ['rows_info', 'DKRT_BOOT']);
  // the next boot would load the debug module alone: the machine is outside the saved selection
  await rt.dk.select([moduleStorePath(device as 'dt2' | 'dn2', DEBUG_MODULE)]);
  await transferCommand(rt.session, ['install', OTHER_ID], path.join(artifacts, 'install-other.log'), 300_000);
  const sine = (await rt.dk.modules()).find((m) => m.name === 'test/sine')!;
  const type = sine.types[0]!;
  const epoch = await epochOf(rt);
  const start = await rt.dk.capacity();
  const bootIndex = (await loadsEntry(rt, sinePath))?.index;
  expect(bootIndex, 'the machine has a selection index from the boot').toBeGreaterThanOrEqual(0);
  await expectLiveCodeOnly(rt, artifacts, moduleStorePath(device as 'dt2' | 'dn2', SHAPE_ID), epoch, start);
  await pickSine(rt);
  await sendCc(rt, MIDI_CHANNEL, AMP_CC[device as 'dt2' | 'dn2'].hold, 127);
  await sendCc(rt, MIDI_CHANNEL, AMP_CC[device as 'dt2' | 'dn2'].decay, 64);
  for (const cc of SEND_CC[device as 'dt2' | 'dn2']) await sendCc(rt, MIDI_CHANNEL, cc, 0);

  expect(await listed(rt, plan, type), 'the loaded machine is in the selection list').toBe(true);
  const first = await notePitch(rt, artifacts, 'before');
  const heard = first.peak;
  expect(heard, `the machine is audible (peak ${heard.toFixed(4)})`).toBeGreaterThan(0.01);
  const ownShort = await shortName(rt, plan, type);
  expect(ownShort, 'the loaded machine has its own short name').not.toBe('MISS');
  const stored = await trackWords(rt, device);

  // one capture: a note held over the unload (the key stays down), then a new note on the absent machine
  const { held, fresh } = await unloadWithNoteHeld(rt, artifacts, sinePath);
  record(artifacts, 'missing-pcm', { heard, held, fresh });
  expect(held, `the key held over the unload renders silence (peak ${held.toExponential(2)})`).toBeLessThan(SILENT);
  expect(fresh, `a new note on the absent machine is silent (peak ${fresh.toExponential(2)})`).toBeLessThan(SILENT);
  await expectJobLeftNothing(rt, 'unload', epoch, { result: 0, unloaded: true });
  expect(await moduleNames(rt), 'the machine is gone from MODULES').toEqual([]);
  expect(await loadsEntry(rt, sinePath), 'LOADS says UNLOADED at the index it had').toMatchObject({ state: 'UNLOADED', index: bootIndex });
  expect((await rt.dk.list()).map((e) => e.path), 'the file is still on the card').toContain(sinePath);
  expect(await shortName(rt, plan, type), 'the track label of the absent machine').toBe('MISS');
  expect(await listed(rt, plan, type), 'the absent machine is not in the selection list').toBe(false);
  await rt.session.expectNoFault('a note on the absent machine');
  expect((await rt.dk.readLog()).filter((e) => e.kind === LOG_KIND.TABLE_BAD), 'a table check failed').toEqual([]);

  // the load through the CLI (the one device proof of `wb transfer load`)
  const back = await transferCommand(rt.session, ['load', sinePath], path.join(artifacts, 'cli-load.log'), 120_000);
  expect(back.at(-1), 'wb transfer load: the done event lists the path').toMatchObject({ event: 'done', op: 'load', done: [sinePath] });
  await expectJobLeftNothing(rt, 'load', epoch, { result: 0, unloaded: false });
  const loaded = (await rt.dk.modules()).find((m) => m.name === 'test/sine')!;
  expect(loaded.types, 'the machine type keeps its number (a track that names it plays it again)').toEqual(sine.types);
  expect(loaded.rows, 'the voice row is the one it had').toBe(sine.rows);
  expect(await loadsEntry(rt, sinePath), 'LOADS says ACTIVE at the index it had').toMatchObject({ state: 'ACTIVE', index: bootIndex });
  expect(await shortName(rt, plan, type), 'the machine has its own short name again').toBe(ownShort);
  const second = await notePitch(rt, artifacts, 'after');
  record(artifacts, 'pitch-report', { before: first, after: second });
  expect(Math.abs(second.hz / first.hz - 1), `the pitch after the load (${second.hz.toFixed(2)} Hz) is the pitch before (${first.hz.toFixed(2)} Hz)`).toBeLessThan(0.01);
  expect(second.peak, `the machine plays again (peak ${second.peak.toFixed(4)} against ${heard.toFixed(4)} before)`).toBeGreaterThan(heard * 0.5);
  const end = await rt.dk.capacity();
  for (const kind of CAPACITY_KINDS) expect(end[kind]?.used, `${kind} in use is as it was before the unload and the load`).toBe(start[kind]?.used);
  const after = await trackWords(rt, device);
  if (stored) expect(after, "the kit's stored knob bytes are the bytes before the unload (the load restores the sound only)").toEqual(stored);

  // the boot path: the selection is the debug module alone, the machine's number stays in the sticky map, and the machines service parks it once the boot's loads are over
  const down = await transferCommand(rt.session, ['unload', sinePath], path.join(artifacts, 'cli-unload.log'), 120_000);
  expect(down.at(-1), 'wb transfer unload: the done event lists the path').toMatchObject({ event: 'done', op: 'unload', done: [sinePath] });
  await rt.dk.select([moduleStorePath(device as 'dt2' | 'dn2', DEBUG_MODULE), moduleStorePath(device as 'dt2' | 'dn2', OTHER_ID)]);
  await restart(rt, plan);
  const parked = await pollUntil(rt.clock, () => shortName(rt, plan, type), (n) => n === 'MISS', { withinMs: 30_000, message: 'the absent machine reads MISS after the restart' });
  expect(parked).toBe('MISS');
  expect(await listed(rt, plan, type), 'the absent machine is not in the selection list after the restart').toBe(false);
  const errors = (await rt.dk.readLog()).filter((e) => e.kind === LOG_KIND.MACHINE_TYPE_EVICTED);
  expect(errors, 'no number was left without a row (MACHINE_TYPE_EVICTED)').toEqual([]);
  // the placeholder parked at boot gives its row back to a live load of the machine: the row is its own again
  expect(await rt.dk.loadAndWait(sinePath), 'the live load of the machine after the boot').toEqual({ result: 0, unloaded: false });
  expect(await shortName(rt, plan, type), 'the machine is its own again after the load').toBe(ownShort);
  await rt.session.expectNoFault('the boot path of an absent machine');
}

/**
 * `RESTART` once the session is stable, then the wait for the new boot in emulated time. Two boots in a row that end before the stable period (30 s of
 * DSP blocks, `DkrtBootInfo.stable`) start the third in safe mode, which loads no module (runtime/core/src/rs/src/safe_mode.rs `ui_pass`).
 */
async function restart(rt: TestRuntime, plan: RuntimePlan): Promise<void> {
  await pollUntil(rt.clock, async () => (await bootInfo(rt.session, plan)).stable, (v) => v === 1, {
    withinMs: 40_000,
    message: 'the session is stable (the boot counter is back to 0) before the restart',
  });
  await rt.dk.restart();
  await rt.dk.waitForBoot();
}

runtimeTests('an unloaded machine reads MISSING and plays silence, and the load restores the sound only', expectMissingAndSilent, { dsp: 'sharc' });
