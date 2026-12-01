import { parseArgs } from 'node:util';
import { parseStore } from './request.ts';

/** `dk:dev` options, read. */
export interface DevArgs {
  /** A patch set or module ids; absent with a preset. */
  target?: string;
  devices: string[];
  keys?: string;
  store: string[];
  trace: boolean;
  out?: string;
  stop: boolean;
  json: boolean;
  watch: boolean;
  boot: boolean;
  /** Refuse when a daemon already answers in the run directory (a caller that must own its daemon). */
  requireFresh: boolean;
  /** `menu`, `ui-demo` or `module:ID`: a named view that sets the target, the store and the keys. */
  preset?: string;
  /** Open the live browser faceplate on the kept daemon (the presets do). */
  panel: boolean;
}

export const USAGE = `usage: dk:dev TARGET [--device dn2[,dt2]] [--keys FILE|TEXT] [--store IDS [--trace]] [--out DIR] [--json] [--boot] [--require-fresh] [--watch] [--stop]
       dk:dev --menu | --ui-demo | --module ID [--device dn2|dt2] [--no-panel] [--stop]
TARGET is a patch set of devices/<device>.toml (emulator) or module ids separated by commas: a core module of the emulator set means this runtime, any other module goes on
the card and is selected at boot. --keys is a script of tap:KEY, wait:MS, wait:EVENT, turn:ENC:BY and shot:NAME (each with *N), or a JSON list. --json prints the report as JSON.`;

/** Read the command line of `dk:dev`; throws a usage error. */
export function parseDevArgs(argv: string[]): DevArgs {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      device: { type: 'string', default: 'dn2' },
      keys: { type: 'string' },
      store: { type: 'string' },
      trace: { type: 'boolean', default: false },
      out: { type: 'string' },
      stop: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      watch: { type: 'boolean', default: false },
      boot: { type: 'boolean', default: false },
      'require-fresh': { type: 'boolean', default: false },
      menu: { type: 'boolean', default: false },
      'ui-demo': { type: 'boolean', default: false },
      module: { type: 'string' },
      'no-panel': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false }, // handled by the caller before parsing
    },
  });
  const presets = [
    values.menu && 'menu',
    values['ui-demo'] && 'ui-demo',
    values.module !== undefined && `module:${values.module}`,
  ].filter(Boolean) as string[];
  if (presets.length > 1) throw new Error('--menu, --ui-demo and --module are alternatives');
  const preset = presets[0];
  if (preset && (positionals.length || values.store !== undefined || values.keys !== undefined || values.trace))
    throw new Error('a preset takes no target, --store, --keys or --trace');
  if (!preset && positionals.length !== 1) throw new Error(USAGE);
  if (!preset && values['no-panel']) throw new Error('--no-panel belongs to a preset');
  if (values.stop && (values.watch || values.boot)) throw new Error('--stop does not combine with --watch or --boot');
  const devices = values.device!.split(',').filter(Boolean);
  if (!devices.length) throw new Error('--device names at least one device');
  if (preset && devices.length !== 1) throw new Error('a preset opens one device');
  return {
    target: positionals[0],
    devices,
    keys: values.keys,
    store: parseStore(values.store),
    trace: values.trace!,
    out: values.out,
    stop: values.stop!,
    json: values.json!,
    watch: values.watch!,
    boot: values.boot!,
    requireFresh: values['require-fresh']!,
    preset,
    panel: preset !== undefined && !values['no-panel'],
  };
}
