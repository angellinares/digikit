/** The native side of a prepared target fixture: a private emulator the webview drives over scoped RPC (Tauri `dsp_fixture_*`). */
export type FixturePhase = 'selected' | 'baseline';

/** The methods `rpc` accepts. The host refuses any other. */
export type FixtureRpcMethod =
  'status' | 'midi.usb.in' | 'midi.usb.out' | 'input.button' | 'input.turn' | 'framebuffer.get';

export interface PreparedTargetFixture {
  run: string;
  folder: string;
  kind: 'machine' | 'fx';
  os: string;
  samplePool: boolean;
  /** With `projectFlow`: the module that brings in the project service, which the card carries. */
  projectCarrier?: string;
  /** The machine that plays the probe takes, when the scenario names one or declares a stimulus (`test/sine` otherwise). */
  probe?: string;
  /** The text of the module's `tests/target` scenario, when it has one. */
  sendScript?: string;
}

/** A stereo float32 little-endian capture at 48 kHz, as the capture hosts return it. */
export interface CheckableTake {
  pcm: ArrayBuffer;
  sampleRate: number;
}

/** One check of the rig's declarative vocabulary on named takes: `kind` and its fields plus `take`, `other`, `relative_to`, `onset` and `channel`. */
export type TakeCheckSpec = Record<string, unknown> & { kind: string; take: string };

export interface TakeCheckResult {
  pass: boolean;
  /** Every number measured. */
  evidence: Record<string, unknown>;
  error?: string | null;
}

/** Evaluate checks on takes natively (`dsp-quality`), stateless: an emulator take and a USB take are checked the same way. One result per check, in order. */
export type CheckTakes = (
  checks: readonly TakeCheckSpec[],
  takes: Readonly<Record<string, CheckableTake | undefined>>,
) => Promise<TakeCheckResult[]>;

/** The request body of the native `check_takes`: `{checks, takes: {name: {rate, pcm_b64}}}`. */
export function takeCheckRequest(
  checks: readonly TakeCheckSpec[],
  takes: Readonly<Record<string, CheckableTake | undefined>>,
): { checks: readonly TakeCheckSpec[]; takes: Record<string, { rate: number; pcm_b64: string }> } {
  const encoded: Record<string, { rate: number; pcm_b64: string }> = {};
  for (const [name, take] of Object.entries(takes)) {
    if (!take) continue;
    const { pcm, sampleRate } = take;
    const bytes = new Uint8Array(pcm);
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    encoded[name] = { rate: sampleRate, pcm_b64: btoa(binary) };
  }
  return { checks, takes: encoded };
}

export interface TargetFixtureHost {
  /** `projectFlow`: the card also carries digikit/remote and the module that brings in the project service, for the project flow of a target test. */
  prepare(module: string, device: string, options?: { projectFlow?: boolean }): Promise<PreparedTargetFixture>;
  /** Boot and settle one phase. May take minutes. */
  open(run: string, phase: FixturePhase): Promise<void>;
  rpc<T = unknown>(run: string, method: FixtureRpcMethod, params?: Record<string, unknown>): Promise<T>;
  captureStart(run: string): Promise<number>;
  /** Stereo float32 little-endian PCM at 48 kHz; empty on cancel. */
  captureFinish(run: string, id: number, cancel: boolean): Promise<ArrayBuffer>;
  /** Reserve a report folder (`out/runs/dsp-target-*`) for a run on a USB device, which has no emulator fixture; `publishTake` and `publishReport` then take the returned run. */
  reserveRun(module: string, device: string): Promise<{ run: string; folder: string }>;
  /** The native side writes `<name>.wav` in the run folder. */
  publishTake(run: string, name: string, pcm: ArrayBuffer): Promise<void>;
  /** The native side validates the report and writes `target-test.json`; returns its path. */
  publishReport(run: string, json: string): Promise<string>;
  /** The native side writes the open phase's screen (the frame bytes) as `failure.oled` in the run folder; returns its path. */
  publishScreen(run: string): Promise<string>;
  /** Idempotent. */
  close(run: string): Promise<void>;
  release(run: string): Promise<{ folder: string }>;
  checkTakes: CheckTakes;
}

/** What a USB target test needs to save its takes and report. */
export type TargetRunPublisher = Pick<TargetFixtureHost, 'reserveRun' | 'publishTake' | 'publishReport'>;

export interface TargetFixtureOutcome {
  folder: string;
  outcome: 'pass' | 'fail';
  detail?: string | null;
}
