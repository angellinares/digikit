import { parse } from 'smol-toml';

export const TARGET_SCRIPT_LIMIT = 64 * 1024;

export const TARGET_TAKES = ['dry', 'wet'] as const;
export type TargetTake = (typeof TARGET_TAKES)[number];

type VerifyEffect = { action: 'verify-effect'; route: 'send' };
type SetSend = { action: 'set-send'; track: 1; value: number };
type Capture = { action: 'capture'; take: TargetTake };
export type CheckAudio = {
  action: 'check-audio';
  min_peak_dbfs: number;
  max_peak_dbfs: number;
  min_difference_db: number;
};

export type TargetStep = VerifyEffect | SetSend | Capture | CheckAudio;

export interface TargetScenario {
  version: 1;
  name: string;
  module: string;
  steps: readonly TargetStep[];
}

export const DEFAULT_TARGET_AUDIO_CHECK: Readonly<CheckAudio> = {
  action: 'check-audio',
  min_peak_dbfs: -60,
  max_peak_dbfs: -0.2,
  min_difference_db: -68,
};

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
      DEFAULT_TARGET_AUDIO_CHECK,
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

function dbfs(value: unknown, key: string, where: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < -120 || value > 0) {
    throw new Error(`${where} ${key} must be between -120 and 0 dBFS.`);
  }
  return value;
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
    case 'check-audio': {
      fields(raw, ['action', 'min_peak_dbfs', 'max_peak_dbfs', 'min_difference_db'], where);
      const minPeak = dbfs(raw.min_peak_dbfs, 'min_peak_dbfs', where);
      const maxPeak = dbfs(raw.max_peak_dbfs, 'max_peak_dbfs', where);
      if (minPeak > maxPeak) throw new Error(`${where} min_peak_dbfs must be at most max_peak_dbfs.`);
      return {
        action: raw.action,
        min_peak_dbfs: minPeak,
        max_peak_dbfs: maxPeak,
        min_difference_db: dbfs(raw.min_difference_db, 'min_difference_db', where),
      };
    }
    default:
      throw new Error(`${where} must have a supported action.`);
  }
}

/** Validate and copy the whole scenario before any target operation can run. */
export function validateTargetScenario(value: unknown): TargetScenario {
  const raw = table(value, 'Target scenario');
  fields(raw, ['version', 'name', 'module', 'steps'], 'Target scenario');
  if (raw.version !== 1) throw new Error('Target scenario version must be 1.');
  if (typeof raw.name !== 'string' || raw.name.trim() === '') throw new Error('Target scenario needs a name.');
  if (typeof raw.module !== 'string' || !/^[a-z0-9_-]+\/[a-z0-9_-]+$/i.test(raw.module) || raw.module.length > 31) {
    throw new Error('Target scenario module must be an author/name ID of at most 31 bytes.');
  }
  if (!Array.isArray(raw.steps) || raw.steps.length !== 6) throw new Error('Target scenario must have six [[steps]].');
  const steps = Array.from(raw.steps, step);
  const [verify, drySend, dry, wetSend, wet, check] = steps;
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
    check.action !== 'check-audio'
  ) {
    throw new Error(
      'Target scenario must verify the effect, set send to 0, capture dry, set a positive send, capture wet, then check audio.',
    );
  }
  return { version: raw.version, name: raw.name, module: raw.module, steps };
}

export function parseTargetScenario(text: string): TargetScenario {
  if (new TextEncoder().encode(text).byteLength > TARGET_SCRIPT_LIMIT)
    throw new Error('Target scenario exceeds 64 KiB.');
  return validateTargetScenario(parse(text));
}
