import { describe, expect, test } from 'vitest';
import { parsePanelKeys } from '../src/panel-keys.ts';

const table =
  '[key_aliases]\n"SYN" = "SRC"\n[[key]]\ncode = 2\nlabel = "SRC"\n[[key]]\ncode = 49\nlabel = "LEVEL push"\n';

describe('parsePanelKeys', () => {
  test('a name is a label or an alias, in any case and spacing', () => {
    const keys = parsePanelKeys('x-leds.toml', table);
    expect(keys.code('src')).toBe(2);
    expect(keys.code('Syn')).toBe(2);
    expect(keys.code('level_push')).toBe(49);
    expect(keys.label(49)).toBe('LEVEL push');
  });

  test('an unknown name throws and lists the labels', () => {
    expect(() => parsePanelKeys('x-leds.toml', table).code('nope')).toThrow(
      /unknown panel key "nope".*SRC, LEVEL push/,
    );
  });

  test('an alias of no label, a repeated label and a repeated code are errors of the file', () => {
    expect(() => parsePanelKeys('x-leds.toml', table.replace('= "SRC"', '= "GONE"'))).toThrow(/names no key label/);
    expect(() => parsePanelKeys('x-leds.toml', table + '[[key]]\ncode = 3\nlabel = "src"\n')).toThrow(/used twice/);
    expect(() => parsePanelKeys('x-leds.toml', table + '[[key]]\ncode = 2\nlabel = "OTHER"\n')).toThrow(
      /code 2 is used twice/,
    );
  });

  test('a device without a table has no keys', () => {
    expect(parsePanelKeys('x-leds.toml', undefined).keys).toEqual([]);
  });
});
