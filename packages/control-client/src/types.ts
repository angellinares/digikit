// Param and result shapes of the control protocol (docs/CONTROL.md). Results list the fields tests use;
// the daemon may send more.

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export const ERR = {
  noFirmware: 1,
  staleSession: 2,
  busy: 3,
  rejected: 4,
  audio: 5,
  fault: 6,
  dspHalted: 7,
  io: 8,
  timeout: 9,
} as const;

export type EventKind =
  | 'halt'
  | 'stall.end'
  | 'underrun'
  | 'session.changed'
  | 'scenario.done'
  | 'firmware.loaded'
  | 'mode'
  | 'card.started'
  | 'card.ready'
  | 'card.error'
  | 'lagged'
  | 'frame'
  | (string & {});

/** A pushed event; `kind` plus kind-specific fields. */
export interface EmuEvent {
  kind: EventKind;
  [key: string]: unknown;
}

export type StartMode = 'auto' | 'snapshot' | 'cold';

/** An ordered logical panel transition queued before the first coupled cold-boot instruction. */
export interface InitialButton {
  code: number;
  down: boolean;
}

export interface FirmwareLoadParams {
  syx: string;
  base_sha256?: string;
  start?: StartMode;
  card?: string;
  dsp_patch?: string;
  force?: boolean;
  /** Reconstruct firmware/card state instead of injecting into the running image. */
  replace?: boolean;
  auto_no?: boolean;
  /** Patch the stock image with the device profile patch set (cached by content). */
  runtime?: boolean;
  patch_set?: string;
  /** With `replace`: a DSP session (true, default) or ColdFire only with the mailbox responder for a peer CPU (false). Kept for the loads after it. */
  dsp?: boolean;
  /** At most 32 transitions; requires a patched coupled boot. The buttons are part of the ready-pair key: a cached pair of the same buttons restores (start auto), another press never hits. Empty preserves the existing key. */
  initial_buttons?: readonly InitialButton[];
}

export type RuntimeIdentity =
  | { patched: false; reason: string; has_runtime?: boolean; modules?: string[]; base_sha256?: string }
  | {
      patched: true;
      has_runtime?: boolean;
      image_id?: string | null;
      set: string;
      cache_hit: boolean;
      modules: string[];
      base_sha256: string;
      cache_file: string;
      seconds: number;
    };

export interface FirmwareLoadResult {
  runtime?: RuntimeIdentity;
  start_used?: string;
  main_changed?: boolean;
  sections_changed?: unknown;
  cache_hit?: boolean;
  seconds?: number;
  [key: string]: unknown;
}

export interface StepParams {
  instructions: number;
  timeout_wall_s?: number;
  [key: string]: unknown;
}

export interface RunUntilParams {
  frames?: number;
  audio_s?: number;
  elapsed?: number;
  icount?: number;
  timeout_wall_s?: number;
  [key: string]: unknown;
}

export interface InputScheduleEvent {
  at_instr?: number;
  [key: string]: unknown;
}

export interface FramebufferParams {
  /** Default current; intro retains the last completed drawing callback before stock presentation. */
  source?: 'current' | 'intro';
  hash?: boolean;
  data?: boolean;
}

export interface FramebufferResult {
  /** Present only when explicitly reading the retained intro drawing. */
  source?: 'intro';
  revision: number;
  /** base64 of the 1024 decoded OLED bytes; absent when `data: false`. */
  data_b64?: string;
  /** hex SHA-256 of the 1024 decoded OLED bytes; present when `hash: true`. */
  sha256?: string;
}

export interface LedsResult {
  led_revision: number;
  /** 128 hex digits (64 LED values). */
  leds: string;
  /** 384 hex digits (64 x r, g, b) or null until any is set. */
  rgb: string | null;
}

export interface CfStatus {
  phase: string;
  ready: boolean;
  main_ui_reached: boolean;
  pc: number;
  error?: string | null;
  filesystem_verified?: boolean | null;
  [key: string]: unknown;
}

export interface Heartbeat {
  stalled: boolean;
  stall_count: number;
  stall_ms: number;
  mainloop_hits: number;
  [key: string]: unknown;
}

/** `status.load`: CPU meters of the last closed window (docs/CONTROL.md). Percent of the chip; `real_*` are
 * estimates from the manuals' cycle tables (devices/cycle-factors.json), `model_pct` is the emulator's own model. */
export interface LoadStatus {
  /** Emulated seconds the window covers (at least 1). */
  window_s: number;
  cf: { model_pct: number; real_pct: number; real_high_pct: number };
  /** null when no DSP runs. */
  dsp: {
    busy_per_block: number;
    model_pct: number;
    real_pct: number;
    real_high_pct: number;
    /** Largest unsmoothed `real_pct` of any window since the meter reset; absent from older controllers. */
    peak_pct?: number;
  } | null;
}

export interface StatusResult {
  mode?: string;
  firmware?: { base_sha256?: string; syx_sha256?: string; injected?: boolean; runtime?: RuntimeIdentity | null } | null;
  cf: CfStatus;
  heartbeat: Heartbeat;
  /** The device's second processor as it runs: "sharc" (a SHARC DSP session), "peer" (a peer CPU runs its program), "responder"
   * (the mailbox stand-in for a peer CPU), "zero" (a DSP stand-in that answers zeros) or "none". */
  dsp?: 'sharc' | 'peer' | 'responder' | 'zero' | 'none' | (string & {});
  audio?: { halted?: unknown; missing_blocks?: number; continuity?: unknown; [key: string]: unknown } | null;
  /** null until the first window has closed (about a second of emulated time) or without a firmware. */
  load?: LoadStatus | null;
  /** Progress of a cold boot inside `firmware.load`, null otherwise. `icount` restarts at 0 on a soft reset: any change is progress. */
  boot?: { icount: number; wall_s: number } | null;
  [key: string]: unknown;
}

export interface WatchdogResult {
  [key: string]: unknown;
}

export interface GuardRange {
  lo: number;
  hi: number;
}
export interface GuardProtect extends GuardRange {
  label: string;
}
export interface GuardSetParams {
  protect: GuardProtect[];
  allow_pc: GuardRange[];
}
export interface GuardHit {
  pc: number;
  addr: number;
  size: number;
  label: string;
  icount: number;
}
export interface GuardReport {
  total: number;
  hits: GuardHit[];
}

export interface PcProbeSpec {
  /** The address of the current-task pointer word. */
  task_ptr?: number | string;
  /** Hits kept per PC (default 8); every hit is counted. */
  keep?: number;
  probes: {
    pc: number | string;
    label?: string;
    /** Guest longs read at each kept hit. */
    words?: (number | string)[];
    /** Longs read from SP at each kept hit (up to 64). */
    stack?: number;
    /** Decode the exception frame at SP and count per (vector, stacked IPL). */
    frame?: boolean;
  }[];
}
/** Or a JSON file on the daemon's host, with `name` selecting one member. */
export type PcProbeSetParams = PcProbeSpec | { file: string; name?: string };
export interface PcProbeReport {
  task_ptr: string | null;
  keep: number;
  probes: {
    pc: string;
    label: string;
    count: number;
    by_task_ipl: { task: string | null; ipl: number; count: number }[];
    by_frame?: { vector: number; stacked_ipl: number; count: number }[];
    hits: {
      n: number;
      icount: number;
      sr: string;
      ipl: number;
      sp: string;
      task: string | null;
      words: (string | null)[];
      stack: (string | null)[];
      frame?: { long: string; vector: number; stacked_sr: string; stacked_ipl: number };
    }[];
  }[];
}
