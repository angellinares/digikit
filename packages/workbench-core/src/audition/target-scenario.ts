import { parse } from 'smol-toml';

export const TARGET_SCRIPT_LIMIT = 64 * 1024;

export const TARGET_TAKES = ['dry', 'wet'] as const;
export type TargetTake = (typeof TARGET_TAKES)[number];

type VerifyEffect = { action: 'verify-effect'; route: 'send' };
type SetSend = { action: 'set-send'; track: 1; value: number };
type Capture = { action: 'capture'; take: TargetTake };

/**
 * A check of the rig's declarative vocabulary (docs/TESTING.md "Sound checks") on a captured take, evaluated natively by `dsp-quality`:
 * `kind` and its fields as in `tests/rig/*.toml`, plus `take` (which take), `other` (a second take, for `differs` and `band-change`),
 * `relative_to` (a take: `tone-fit` `amp` and `tol` are ratios to that take's tone at `reference_freq`, default the check's `freq`), `onset` (`capture`, the default,
 * or `auto`: from the first frame above 0.1 % of the take's peak) and `channel` (`left`, the default, `right`, `mid`, or `both` for the
 * level kinds). Blocks are 32 frames, counted from the onset.
 */
export type CheckStep = Record<string, unknown> & { action: 'check'; kind: string; take: TargetTake };

export type TargetStep = VerifyEffect | SetSend | Capture | CheckStep;

/** Kinds that need the rig's instrumentation, state or reference tables: refused here before any target operation (`dsp-quality` refuses them too). */
const RIG_ONLY_KINDS = [
  'instructions',
  'state-word',
  'state-untouched-beyond',
  'cursor',
  'voice-active',
  'voice-ends',
  'sample-at',
  'description',
  'master-equals-input',
  'master-equals-scratch',
  'scales-input',
  'same-as',
  'matches-table',
];

/**
 * `[stimulus]`: a sustained probe in place of the 150 ms trigger tap. Both takes play `note` (MIDI note, 0 to 127) at `velocity` (1 to 127, default 100)
 * on Track 1 over MIDI: the note-on, `gate_ms` of emulated time, the note-off, and the capture runs `capture_ms` (default `gate_ms` + 1500) after the
 * note-on. `hold` (default false) sets AMP HOLD to NOTE first, so the stock envelope keeps the voice at full level while the key is down.
 * `machine` names the probe machine of the fixture card (default `test/sine-hold`, which sounds until its note-off; `test/sine` ends after 2 s).
 */
export interface TargetStimulus {
  note: number;
  velocity: number;
  gate_ms: number;
  capture_ms: number;
  hold: boolean;
  machine?: string;
}

export interface TargetScenario {
  version: 1;
  name: string;
  module: string;
  /** Absent: the take is one tap of the trigger key (150 ms). */
  stimulus?: TargetStimulus;
  steps: readonly TargetStep[];
}

export const STIMULUS_GATE_LIMIT_MS = 60_000;

const peakAt = (dbfs: number) => 10 ** (dbfs / 20);

/** Without authored checks: both takes peak within -60 and -0.2 dBFS, and the wet take audibly differs from the dry one (level, spectrum or its change in time by 1 dB). */
export function defaultTargetChecks(requireDifference: boolean): CheckStep[] {
  const peak = (take: TargetTake): CheckStep => ({
    action: 'check',
    kind: 'peak',
    take,
    channel: 'both',
    min: peakAt(-60),
    max: peakAt(-0.2),
  });
  return [
    peak('dry'),
    peak('wet'),
    ...(requireDifference
      ? [
          {
            action: 'check' as const,
            kind: 'band-change',
            take: 'wet' as const,
            other: 'dry',
            onset: 'auto',
            any_of: { min_abs_level_delta_db: 1, min_spectral_change_db: 1, min_time_variation_db: 1 },
          },
        ]
      : []),
  ];
}

export function defaultSendScenario(module: string): TargetScenario {
  return {
    version: 1,
    name: 'Track 1 send fixture',
    module,
    steps: [
      { action: 'verify-effect', route: 'send' },
      { action: 'set-send', track: 1, value: 0 },
      { action: 'capture', take: 'dry' },
      { action: 'set-send', track: 1, value: 112 },
      { action: 'capture', take: 'wet' },
      ...defaultTargetChecks(true),
    ],
  };
}

function table(value: unknown, where: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${where} must be a table.`);
  return value as Record<string, unknown>;
}

function fields(value: Record<string, unknown>, known: readonly string[], where: string): void {
  const unknown = Object.keys(value).find((key) => !known.includes(key));
  if (unknown !== undefined) throw new Error(`${where} has an unknown field "${unknown}".`);
}

function takeName(raw: Record<string, unknown>, key: string, where: string, required: boolean): TargetTake | undefined {
  const value = raw[key];
  if (value === undefined && !required) return undefined;
  if (value !== 'dry' && value !== 'wet') throw new Error(`${where} ${key} must be "dry" or "wet".`);
  return value;
}

function checkStep(raw: Record<string, unknown>, where: string): CheckStep {
  const kind = raw.kind;
  if (typeof kind !== 'string' || kind === '') throw new Error(`${where} needs a check kind.`);
  if (RIG_ONLY_KINDS.includes(kind)) throw new Error(`${where} kind "${kind}" needs the rig and cannot check a take.`);
  const take = takeName(raw, 'take', where, true)!;
  takeName(raw, 'other', where, false);
  takeName(raw, 'relative_to', where, false);
  const bad = Object.entries(raw).find(([, value]) => typeof value === 'number' && !Number.isFinite(value));
  if (bad) throw new Error(`${where} ${bad[0]} must be a finite number.`);
  return { ...raw, action: 'check', kind, take };
}

function integer(raw: Record<string, unknown>, key: string, min: number, max: number, fallback?: number): number {
  const value = raw[key] ?? fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`Stimulus ${key} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

function stimulus(value: unknown): TargetStimulus {
  const raw = table(value, 'Stimulus');
  fields(raw, ['note', 'velocity', 'gate_ms', 'capture_ms', 'hold', 'machine'], 'Stimulus');
  const gate_ms = integer(raw, 'gate_ms', 1, STIMULUS_GATE_LIMIT_MS);
  const capture_ms = integer(raw, 'capture_ms', gate_ms, STIMULUS_GATE_LIMIT_MS * 2, gate_ms + 1500);
  const hold = raw.hold ?? false;
  if (typeof hold !== 'boolean') throw new Error('Stimulus hold must be true or false.');
  const machine = raw.machine;
  if (machine !== undefined && (typeof machine !== 'string' || !/^[a-z0-9_-]+\/[a-z0-9_-]+$/i.test(machine))) {
    throw new Error('Stimulus machine must be an author/name module ID.');
  }
  return {
    note: integer(raw, 'note', 0, 127),
    velocity: integer(raw, 'velocity', 1, 127, 100),
    gate_ms,
    capture_ms,
    hold,
    ...(machine === undefined ? {} : { machine }),
  };
}

function step(value: unknown, index: number): TargetStep {
  const where = `Step ${index + 1}`;
  const raw = table(value, where);
  switch (raw.action) {
    case 'verify-effect':
      fields(raw, ['action', 'route'], where);
      if (raw.route !== 'send') throw new Error(`${where} route must be "send".`);
      return { action: raw.action, route: raw.route };
    case 'set-send':
      fields(raw, ['action', 'track', 'value'], where);
      if (raw.track !== 1) throw new Error(`${where} track must be 1.`);
      if (typeof raw.value !== 'number' || !Number.isInteger(raw.value) || raw.value < 0 || raw.value > 127) {
        throw new Error(`${where} value must be an integer between 0 and 127.`);
      }
      return { action: raw.action, track: raw.track, value: raw.value };
    case 'capture':
      fields(raw, ['action', 'take'], where);
      if (raw.take !== 'dry' && raw.take !== 'wet') throw new Error(`${where} take must be "dry" or "wet".`);
      return { action: raw.action, take: raw.take };
    case 'check':
      return checkStep(raw, where);
    default:
      throw new Error(`${where} must have a supported action.`);
  }
}

/** Validate and copy the whole scenario before any target operation can run. */
export function validateTargetScenario(value: unknown): TargetScenario {
  const raw = table(value, 'Target scenario');
  fields(raw, ['version', 'name', 'module', 'stimulus', 'steps'], 'Target scenario');
  if (raw.version !== 1) throw new Error('Target scenario version must be 1.');
  if (typeof raw.name !== 'string' || raw.name.trim() === '') throw new Error('Target scenario needs a name.');
  if (typeof raw.module !== 'string' || !/^[a-z0-9_-]+\/[a-z0-9_-]+$/i.test(raw.module) || raw.module.length > 31) {
    throw new Error('Target scenario module must be an author/name ID of at most 31 bytes.');
  }
  if (!Array.isArray(raw.steps) || raw.steps.length < 6) {
    throw new Error('Target scenario must have five [[steps]] and then at least one `check`.');
  }
  const steps = Array.from(raw.steps, step);
  const [verify, drySend, dry, wetSend, wet] = steps;
  if (
    verify.action !== 'verify-effect' ||
    drySend.action !== 'set-send' ||
    drySend.value !== 0 ||
    dry.action !== 'capture' ||
    dry.take !== 'dry' ||
    wetSend.action !== 'set-send' ||
    wetSend.value === 0 ||
    wet.action !== 'capture' ||
    wet.take !== 'wet' ||
    steps.slice(5).some((later) => later.action !== 'check')
  ) {
    throw new Error(
      'Target scenario must verify the effect, set send to 0, capture dry, set a positive send, capture wet, then `check` steps.',
    );
  }
  return {
    version: raw.version,
    name: raw.name,
    module: raw.module,
    ...(raw.stimulus === undefined ? {} : { stimulus: stimulus(raw.stimulus) }),
    steps,
  };
}

export function parseTargetScenario(text: string): TargetScenario {
  if (new TextEncoder().encode(text).byteLength > TARGET_SCRIPT_LIMIT)
    throw new Error('Target scenario exceeds 64 KiB.');
  return validateTargetScenario(parse(text));
}
