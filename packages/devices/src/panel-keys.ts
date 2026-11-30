// The panel keys of one device: names to wire codes, from `devices/<stem>-leds.toml` (`[[key]] code, label` and `[key_aliases]`).
// This is the one place that names a panel key. The Workbench faceplate and the test harness both resolve a key through it.
import { parse as parseToml } from 'smol-toml';

/** One key of the panel table. */
export interface PanelKey {
  readonly code: number;
  readonly label: string;
}

export const normalizeKeyName = (name: string): string =>
  name
    .trim()
    .toUpperCase()
    .replace(/[\s_]+/g, ' ');

type Table = Record<string, unknown>;

/** The key names of one device. A name is case-insensitive; runs of spaces and underscores count as one space. */
export class PanelKeys {
  /** The keys in table order. */
  readonly keys: readonly PanelKey[];
  readonly #byName: ReadonlyMap<string, number>;
  readonly #byCode: ReadonlyMap<number, string>;

  constructor(keys: readonly PanelKey[], byName: ReadonlyMap<string, number>) {
    this.keys = keys;
    this.#byName = byName;
    this.#byCode = new Map(keys.map((k) => [k.code, k.label]));
  }

  /** The wire code of a label or an alias, or undefined. */
  find(name: string): number | undefined {
    return this.#byName.get(normalizeKeyName(name));
  }

  /** The wire code of a label or an alias; an unknown name throws an error that lists the labels. */
  code(name: string): number {
    const code = this.find(name);
    if (code === undefined)
      throw new Error(
        `unknown panel key ${JSON.stringify(name)} (labels: ${this.keys.map((k) => k.label).join(', ')})`,
      );
    return code;
  }

  /** The label of the key with this code, or undefined. */
  label(code: number): string | undefined {
    return this.#byCode.get(code);
  }
}

/** The key table of `text` (the content of `<stem>-leds.toml`; undefined or empty: a device without one has no keys). */
export function parsePanelKeys(file: string, text: string | undefined): PanelKeys {
  const doc = (text === undefined ? {} : parseToml(text)) as Table;
  const rows = Array.isArray(doc.key) ? (doc.key as Table[]) : [];
  const keys: PanelKey[] = rows.map((row, i) => {
    if (!Number.isInteger(row.code) || typeof row.label !== 'string' || row.label === '')
      throw new Error(`devices/${file}: [[key]] #${i + 1} needs an integer code and a label`);
    return { code: row.code as number, label: row.label };
  });
  const byName = new Map<string, number>();
  const byCode = new Map<number, string>();
  for (const key of keys) {
    const name = normalizeKeyName(key.label);
    if (byName.has(name)) throw new Error(`devices/${file}: key label ${JSON.stringify(key.label)} is used twice`);
    if (byCode.has(key.code)) throw new Error(`devices/${file}: key code ${key.code} is used twice`);
    byName.set(name, key.code);
    byCode.set(key.code, key.label);
  }
  const aliases = (doc.key_aliases ?? {}) as Table;
  for (const [alias, target] of Object.entries(aliases)) {
    const name = normalizeKeyName(alias);
    const code = typeof target === 'string' ? byName.get(normalizeKeyName(target)) : undefined;
    if (code === undefined) throw new Error(`devices/${file}: [key_aliases] ${alias} names no key label`);
    if (byName.has(name)) throw new Error(`devices/${file}: [key_aliases] ${alias} is a key label or is listed twice`);
    byName.set(name, code);
  }
  return new PanelKeys(keys, byName);
}
