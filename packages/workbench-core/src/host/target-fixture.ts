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
  /** The text of the module's `tests/target` scenario, when it has one. */
  sendScript?: string;
}

export interface TargetFixtureHost {
  prepare(module: string, device: string): Promise<PreparedTargetFixture>;
  /** Boot and settle one phase. May take minutes. */
  open(run: string, phase: FixturePhase): Promise<void>;
  rpc<T = unknown>(run: string, method: FixtureRpcMethod, params?: Record<string, unknown>): Promise<T>;
  captureStart(run: string): Promise<number>;
  /** Stereo float32 little-endian PCM at 48 kHz; empty on cancel. */
  captureFinish(run: string, id: number, cancel: boolean): Promise<ArrayBuffer>;
  /** The native side writes `<name>.wav` in the run folder. */
  publishTake(run: string, name: string, pcm: ArrayBuffer): Promise<void>;
  /** The native side validates the report and writes `target-test.json`; returns its path. */
  publishReport(run: string, json: string): Promise<string>;
  /** The native side writes the open phase's screen (the frame bytes) as `failure.oled` in the run folder; returns its path. */
  publishScreen(run: string): Promise<string>;
  /** Idempotent. */
  close(run: string): Promise<void>;
  release(run: string): Promise<{ folder: string }>;
}

export interface TargetFixtureOutcome {
  folder: string;
  outcome: 'pass' | 'fail';
  detail?: string | null;
}
