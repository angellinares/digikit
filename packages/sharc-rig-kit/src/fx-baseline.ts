/** The shared FX conformance matrix, also read by the native quality runner. */
import { readFileSync } from 'node:fs';
import { parse } from 'smol-toml';

export const FX_SIGNALS = ['silence', 'dc', 'square', 'noise', 'impulse', 'sine', 'ramp'] as const;
export type FxSignal = (typeof FX_SIGNALS)[number];

function table(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error('Expected a table in fx-baseline.toml.');
  return value as Record<string, unknown>;
}

function integer(value: unknown, key: string, minimum = 1): number {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum) return value;
  throw new Error(`Expected ${key} to be an integer of at least ${minimum} in fx-baseline.toml.`);
}

function signal(value: unknown): FxSignal {
  const match = FX_SIGNALS.find((known) => known === value);
  if (!match) throw new Error(`Unknown input ${String(value)} in fx-baseline.toml.`);
  return match;
}

function signals(value: unknown): FxSignal[] {
  if (!Array.isArray(value) || !value.length) throw new Error('Expected inputs in fx-baseline.toml.');
  return value.map(signal);
}

function readBaseline() {
  const file = new URL('./fx-baseline.toml', import.meta.url);
  const config = parse(readFileSync(file, 'utf8'));
  const checks = table(config.signals);
  const parameters = table(config.parameters);
  const modulation = table(config.modulation);
  const long = table(config.long);
  if (!Array.isArray(config.switching) || !config.switching.length)
    throw new Error('Expected switching cases in fx-baseline.toml.');
  return {
    signals: { inputs: signals(checks.inputs), blocks: integer(checks.blocks, 'signals.blocks') },
    parameters: {
      inputs: signals(parameters.inputs),
      blocks: integer(parameters.blocks, 'parameters.blocks'),
      singleInput: signal(parameters.single_input),
    },
    modulation: {
      input: signal(modulation.input),
      blocks: integer(modulation.blocks, 'modulation.blocks'),
      seed: integer(modulation.seed, 'modulation.seed', 0),
    },
    switching: config.switching.map((value) => {
      const item = table(value);
      return {
        input: signal(item.input),
        blocks: integer(item.blocks, 'switching.blocks'),
        interval: integer(item.interval, 'switching.interval'),
      };
    }),
    long: { input: signal(long.input), blocks: integer(long.blocks, 'long.blocks') },
  };
}

export const FX_BASELINE = readBaseline();
