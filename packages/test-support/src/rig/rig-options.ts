import type { RuntimeCase } from './test-runtime.ts';
import type { CardSpec } from '../card/card-spec.ts';
import type { FxCardPreset } from './fx-card-preset.ts';
import type { PatchExec, PreparedRuntimePlan } from './runtime-plan.ts';
import type { SafetyPolicy, runtimeSafety } from '../safety/write-safety.ts';

/** The image a rig boots. `listed`: the image made ahead for static module roots; `patchExec`: built at test time; `plain`: a patched-in module without a runtime (the roots and the runner as `listed` and `patchExec` take them); `daemon`: the daemon patches stock itself. */
export type RigImageRequest =
  | { kind: 'listed'; roots?: string[]; symbols?: string[]; patchSet?: string; exec?: PatchExec }
  | { kind: 'patchExec'; exec?: PatchExec; symbols?: string[] }
  | { kind: 'plain'; symbols?: string[]; roots?: string[]; exec?: PatchExec }
  | { kind: 'daemon'; patchSet?: string };

/**
 * The first card is `small` (a blank 1 MiB file), `daemon` (a fresh rig leaves the card to the daemon: the stock initialisation of a blank card), or the spec a function
 * gives for the rig's module helper. Without one, a fresh rig starts on the cached live card and a reusable one on a blank store card.
 */
export type RigInitialCard =
  'small' | 'daemon' | ((rig: { mod: (id: string, as?: string) => { name: string; file: string } }) => CardSpec);

export interface RigCards {
  initial?: RigInitialCard;
  /** Named cards of a prepared session (an FX route suite); each is built once into the card cache. Needs `inventory`. */
  presets?: Record<string, FxCardPreset>;
  /** The module files every preset card holds (each preset selects among them), the card cache kind and the name of a file on the card (default `m<index>.dkm`). */
  inventory?: {
    modules: string[];
    kind: string;
    fileName?: (id: string, index: number) => string;
    /** Every baseline names the prepared image (its boot must load that image). */
    pinImage?: boolean;
  };
  /** The preset the first baseline is. */
  initialPreset?: string;
  /** A fresh rig's first card, built by the caller (instead of the cached live card). */
  cardImage?: () => Promise<string>;
  /** Seed every card with the stock firmware's project. */
  project?: boolean;
  /**
   * The stable period of the card's selection record in DSP blocks. A fresh rig's live card defaults to `LIVE_STABLE_BLOCKS` (1500: one second); 0 is the runtime's
   * default of 30 s (a test of the boot counter), which the cards of a reusable rig always have.
   */
  stableBlocks?: number;
}

export type SafetyReport = ReturnType<typeof runtimeSafety>;

export interface RigSafety {
  /** `off`: no write watch (a session that has none today). */
  policy?: SafetyPolicy | 'off';
  /** Store sectors besides the two selection sectors that the test writes on purpose. */
  storeExtra?: number[];
  /** Uploads and project writes are part of the scenario: card writes may be the store range and the firmware project sectors only. */
  uploads?: boolean;
  /** A CPU exception is part of the scenario: faults of the session are not an error. */
  faults?: boolean;
  /** More checks after the daemon has closed. */
  onClose?: (report: SafetyReport) => void;
}

/** Evidence a suite collects at a case end and after close, besides the safety check. */
export interface RigEvidence {
  caseEnd?: (runtime: RuntimeCase, tag: string) => Promise<void>;
  afterClose?: () => Promise<void>;
}

export interface RigOptions {
  image?: RigImageRequest;
  /** Default: from the device data (a device without a DSP runs cold). */
  dsp?: 'zero' | 'sharc' | 'cold';
  cards?: RigCards;
  safety?: RigSafety;
  /** `reusable`: one daemon, a claimed run dir, every case reloads; `fresh`: one case on its own daemon in the cached run dir. */
  lifecycle?: 'fresh' | 'reusable';
  /** Answer the boot window through the daemon (`auto_no`, default true); a test that sets it false answers the window itself. */
  autoNo?: boolean;
  /** Boot paused at the ready point and settle by stepping. */
  hold?: boolean;
  /** Accept missing filesystem verification, reject explicit failure. */
  relaxFs?: boolean;
  /** Configure coupled audio without loading stock firmware before the first baseline. */
  startEmpty?: boolean;
  /** Deliver genuine guest CPU exceptions during the initial baseline as well. */
  deliverExceptions?: boolean;
  /** Panel keys by name (the device key table) or code, pressed or released before every cold boot. */
  initialButtons?: readonly { key: string | number; down: boolean }[];
  /** Stall threshold of the daemon in emulated ms. */
  stallMs?: number;
  /** Daemon environment besides the write watch; a function gets the prepared plan. */
  env?: Record<string, string> | ((prepared: PreparedRuntimePlan | undefined) => Record<string, string>);
  /** Mirror the module store under the run dir (needs a temporary run dir). */
  mirror?: boolean;
  /** Keep a fresh run dir even for a reusable rig. */
  fresh?: boolean;
  evidence?: RigEvidence;
  /** A trace replay (`DIGI_REPLAY`) refuses to start a real rig (`refuse`, the default), or serves the case from the trace (`serve`). */
  replay?: 'refuse' | 'serve';
}
