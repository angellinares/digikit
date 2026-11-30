import { REDRAW, SETTLE, pickSine, type Rt } from './panel-waits.ts';
import { panelKey, panelTurn } from './panel-ops.ts';
import { trackType } from './project-slot.ts';

/** A run-time machine to put on a track: its assigned type (`dynType`) and its position `hint` in the machine list. */
export interface PanelMachine {
  track: number;
  type: number;
  hint: number;
}

/** Choose the machine of list position `hint` on the selected track until the track holds `type` (the DT2 list position shifts by one with the stock machines). */
export async function selectDt2(rt: Rt, track: number, type: number, hint: number): Promise<void> {
  const { session } = rt;
  const seen: [number, number][] = [];
  // The first SRC list after a project save may not take (the keys go to the save's leftovers), so the hint is tried up to four times;
  // every try starts from the top of the list (12 UP presses), so it does not depend on the machine the track holds.
  for (const downs of [hint, hint, hint, hint, hint + 1, hint - 1]) {
    await pickSine(rt, downs, 12);
    seen.push([downs, await trackType(session, track)]);
    if (seen.at(-1)![1] === type) return;
  }
  throw new Error(`no list position gives type ${type} on track ${track}: (downs, type) ${JSON.stringify(seen)}`);
}

/** Put the machine of type `type` on `track` from the list cursor where it stands (no UP presses, so the setup stays short): the position `hint` and its neighbours are tried until the track holds `type` (Python `select_type`). */
export async function selectType(rt: Rt, track: number, type: number, hint: number): Promise<number> {
  const { session } = rt;
  const seen: [number, number][] = [];
  for (const downs of [hint, hint + 1, hint - 1, hint + 2, hint + 3]) {
    await pickSine(rt, downs);
    seen.push([downs, await trackType(session, track)]);
    if (seen.at(-1)![1] === type) return downs;
  }
  throw new Error(`no list position gives type ${type} on track ${track}: (downs, type) ${JSON.stringify(seen)}`);
}

/** The panel script that makes a project: the machines on their tracks with two parameter values, then on track 1 a note trig with a p-lock and a sound lock. */
export async function buildPanelProject(
  rt: Rt,
  machines: PanelMachine[],
  { lockTurn = 11, soundLockTurn = 2 } = {},
): Promise<void> {
  const { session } = rt;
  const dt2 = session.options.device === 'dt2';
  for (const m of machines) {
    if (m.track !== 1) await rt.ui.tap(`TRIG ${m.track}`, { until: { ms: 300, why: REDRAW }, held: 'TRK' });
    if (dt2) await selectDt2(rt, m.track, m.type, m.hint);
    else await pickSine(rt, m.hint);
    await rt.ui.tap(dt2 ? 'SRC' : 'SYN', { until: { ms: 300, why: REDRAW } });
    for (const [enc, by] of [
      ['ENC A', 9],
      ['ENC B', -7],
    ] as const)
      await panelTurn(rt, enc, by, 100);
  }
  if (machines.some((m) => m.track !== 1)) await rt.ui.tap('TRIG 1', { until: { ms: 300, why: REDRAW }, held: 'TRK' });
  // a trig, a p-lock and a sound lock on it: GRID RECORDING, tap the trig, hold it and turn knobs
  await rt.ui.tap('RECORD', { until: { ms: 200, why: REDRAW } });
  await rt.ui.tap('TRIG 1', { until: { ms: 200, why: REDRAW } });
  await panelKey(session, 'TRIG 1', true);
  await rt.ui.wait({ ms: 100, why: SETTLE });
  await panelTurn(rt, 'ENC C', lockTurn, 100);
  await panelTurn(rt, 'LEVEL', soundLockTurn, 300);
  await panelKey(session, 'TRIG 1', false);
  await rt.ui.wait({ ms: 300, why: SETTLE });
  await rt.ui.tap('RECORD', { until: { ms: 200, why: REDRAW } });
}
