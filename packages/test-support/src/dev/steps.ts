import fs from 'node:fs';
import path from 'node:path';
import { parseInlineSteps, type StepDef } from '@digi/workbench-core/calibration/steps.ts';
import type { Clock } from '../emulated-clock.ts';
import { pollUntil } from '../emulated-clock.ts';
import { oledPng } from '../oled-png.ts';
import type { StackView } from '../boot-window.ts';
import type { Key } from '../input-path.ts';
import type { Until } from '../rig/ui.ts';

/** A key script: the steps of `--keys`, from a JSON list or the inline syntax (`tap:KEY`, `wait:MS`, `turn:ENC:BY`, `shot:NAME`, `*N`, `#` comments). */
export function parseKeys(text: string): StepDef[] {
  const trimmed = text.trim();
  if (!trimmed.startsWith('[')) return parseInlineSteps(text);
  const list: unknown = JSON.parse(trimmed);
  if (!Array.isArray(list)) throw new Error('a key script in JSON is a list of steps');
  return list.map((raw, i): StepDef => {
    const s = raw as Record<string, unknown>;
    if (Array.isArray(s.tap)) {
      const keys = s.tap as Key[];
      if (keys.length !== 2) throw new Error(`key script step ${i + 1}: a chord is two keys, the held one first`);
      return { action: 'key', key: keys[1], held: keys[0] };
    }
    if (s.tap !== undefined) return { action: 'key', key: s.tap };
    if (typeof s.wait_ms === 'number') return { action: 'wait', ms: s.wait_ms };
    if (s.turn !== undefined) return { action: 'turn', encoder: s.turn, by: typeof s.by === 'number' ? s.by : 1 };
    if (typeof s.shot === 'string') return { action: 'shot', name: s.shot };
    throw new Error(`key script step ${i + 1}: cannot read ${JSON.stringify(raw)}`);
  });
}

/** `--keys` is a file, an inline script, or absent (one frame, `main`). */
export function loadKeys(keys: string | undefined): StepDef[] {
  if (!keys) return [{ action: 'shot', name: 'main' }];
  let text = keys;
  try {
    if (fs.statSync(keys).isFile()) text = fs.readFileSync(keys, 'utf8');
  } catch {
    /* not a file: an inline script (also one longer than a file name) */
  }
  return parseKeys(text);
}

/** What a step needs of the running emulator (a fake in tests). */
export interface StepEmu {
  readonly clock: Clock;
  readonly ui: {
    tap(key: Key, opts: { until: Until; held?: Key }): Promise<void>;
    turn(encoder: Key, detents: number, opts: { until: Until }): Promise<void>;
    wait(until: Until): Promise<void>;
  };
  /** The firmware's view stack, top view first; empty when the device has no facts. */
  stack(): Promise<StackView[]>;
  /** The OLED as its 1024 decoded bytes. */
  frame(): Promise<Uint8Array>;
  /** Wait for a runtime event of this kind (`wait:EVENT`). */
  waitEvent(kind: string, withinMs: number): Promise<void>;
}

/** What the firmware showed after one step. */
export interface ObservedStep {
  step: string;
  /** The view stack, top first: `view:class` in hex, and `*` after a view that hides those below it. */
  stack: string[];
  /** The frame, as a short hash. */
  frame: string;
  /** The PNG written by a `shot` step. */
  shot?: string;
}

const hex = (n: number) => n.toString(16);
export const stackText = (stack: StackView[]): string[] =>
  stack.map((v) => `${hex(v.view)}:${hex(v.vptr)}${v.opaque ? '*' : ''}`);

const frameHash = (frame: Uint8Array): string => {
  let h = 0x811c9dc5;
  for (const b of frame) h = Math.imul(h ^ b, 0x01000193) >>> 0;
  return h.toString(16).padStart(8, '0');
};

/** The firmware has applied an input once the inputs are drained; a view change (a SETTINGS press, a modal) is seen by the stack in the report, not waited for. */
const DRAINED: Until = { drained: true };
/** Emulated ms between two reads of the frame that must agree before a shot is taken. */
const SETTLE_POLL_MS = 60;
/** A frame that still changes after this much emulated time is taken as it is. */
const SETTLE_LIMIT_MS = 3000;

/** The frame once two reads `SETTLE_POLL_MS` apart agree (an animation or a redraw after an input has finished), or after the limit. */
export async function settledFrame(emu: Pick<StepEmu, 'clock' | 'frame'>): Promise<Uint8Array> {
  let last: Uint8Array | undefined;
  try {
    return await pollUntil(
      emu.clock,
      async () => {
        const now = await emu.frame();
        const same = last !== undefined && Buffer.compare(last, now) === 0;
        last = now;
        return { now, same };
      },
      (r) => r.same,
      { withinMs: SETTLE_LIMIT_MS, intervalMs: SETTLE_POLL_MS, message: 'frame settles' },
    ).then((r) => r.now);
  } catch {
    return last ?? emu.frame();
  }
}

const label = (s: StepDef): string => {
  switch (s.action) {
    case 'key':
      return s.held !== undefined ? `tap:${String(s.held)}+${String(s.key)}` : `tap:${String(s.key)}`;
    case 'turn':
      return `turn:${String(s.encoder)}:${String(s.by)}`;
    case 'wait':
      return s.event !== undefined ? `wait:${String(s.event)}` : `wait:${String(s.ms)}`;
    default:
      return `shot:${String(s.name)}`;
  }
};

/**
 * Play a key script from the main screen: inputs wait for the firmware to take them (`drained`), `wait:EVENT` for a runtime event, `wait:MS` is the explicit
 * emulated-time escape, and `shot:NAME` writes `NAME.png` (4x) of the frame once it has settled. Returns what the firmware showed after each step.
 */
export async function runSteps(emu: StepEmu, steps: StepDef[], outDir: string): Promise<ObservedStep[]> {
  const observed: ObservedStep[] = [];
  for (const s of steps) {
    let shot: string | undefined;
    let frame: Uint8Array | undefined;
    if (s.action === 'key') await emu.ui.tap(s.key as Key, { until: DRAINED, held: s.held as Key | undefined });
    else if (s.action === 'turn') await emu.ui.turn(s.encoder as Key, s.by as number, { until: DRAINED });
    else if (s.action === 'wait' && s.event !== undefined) await emu.waitEvent(String(s.event), 10_000);
    else if (s.action === 'wait') await emu.ui.wait({ ms: s.ms as number, why: 'key script wait:MS' });
    else if (s.action === 'shot') {
      frame = await settledFrame(emu);
      fs.mkdirSync(outDir, { recursive: true });
      shot = path.join(outDir, `${String(s.name)}.png`);
      fs.writeFileSync(shot, oledPng(frame));
    } else throw new Error(`key script: unknown step ${JSON.stringify(s)}`);
    frame ??= await emu.frame();
    observed.push({
      step: label(s),
      stack: stackText(await emu.stack()),
      frame: frameHash(frame),
      ...(shot ? { shot } : {}),
    });
  }
  return observed;
}
