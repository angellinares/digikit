// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { createEffect, createRoot } from 'solid-js';
import { createAppearance, palettes, themes } from '../src/appearance';
import type { KeyValue } from '@digi/workbench-core/storage.ts';

function fakeStorage(initial: Record<string, string> = {}): KeyValue & { data: Map<string, string> } {
  const data = new Map(Object.entries(initial));
  return {
    data,
    get: (key: string) => data.get(key) ?? null,
    set: (key: string, value: string) => void data.set(key, value),
    remove: (key: string) => void data.delete(key),
  } as KeyValue & { data: Map<string, string> };
}

function make(initial?: Record<string, string>) {
  const storage = fakeStorage(initial);
  const root = document.createElement('html');
  const appearance = createRoot(() => createAppearance(storage, root));
  return { storage, root, appearance };
}

const T = 'digikit.appearance.theme';
const P = 'digikit.appearance.palette';

describe('appearance', () => {
  it('defaults to Digikit with Lavender and marks the root', () => {
    const { appearance, root } = make();
    expect([appearance.theme(), appearance.palette()]).toEqual(['digikit', 'lavender']);
    expect([root.dataset.theme, root.dataset.palette]).toEqual(['digikit', 'lavender']);
  });

  it('gives each theme its default palette until one is chosen', () => {
    const { appearance, root } = make();
    appearance.selectTheme('slate');
    expect(appearance.palette()).toBe('violet');
    expect(root.dataset.palette).toBe('violet');
    appearance.selectPalette('sand');
    appearance.selectTheme('digikit');
    expect(appearance.palette()).toBe('sand');
  });

  it('persists the selection and restores it', () => {
    const first = make();
    first.appearance.selectTheme('slate');
    first.appearance.selectPalette('fog');
    expect([first.storage.get(T), first.storage.get(P)]).toEqual(['slate', 'fog']);
    const again = make(Object.fromEntries(first.storage.data));
    expect([again.appearance.theme(), again.appearance.palette()]).toEqual(['slate', 'fog']);
    expect([again.root.dataset.theme, again.root.dataset.palette]).toEqual(['slate', 'fog']);
  });

  it('ignores an unknown selection', () => {
    const { appearance, storage } = make();
    appearance.selectTheme('nope');
    appearance.selectPalette('nope');
    expect([appearance.theme(), appearance.palette(), storage.get(T), storage.get(P)]).toEqual([
      'digikit',
      'lavender',
      null,
      null,
    ]);
  });

  it('migrates the old linear theme to Slate with Violet', () => {
    const { appearance, storage } = make({ [T]: 'linear' });
    expect([appearance.theme(), appearance.palette()]).toEqual(['slate', 'violet']);
    expect([storage.get(T), storage.get(P)]).toEqual(['slate', 'violet']);
  });

  it('keeps a stored palette over the migrated one', () => {
    const { appearance } = make({ [T]: 'linear', [P]: 'tide' });
    expect([appearance.theme(), appearance.palette()]).toEqual(['slate', 'tide']);
  });

  it('migrates cand-<palette> themes to Digikit with that palette', () => {
    expect(make({ [T]: 'cand-sand' }).appearance.palette()).toBe('sand');
    expect(make({ [T]: 'cand-amber' }).appearance.palette()).toBe('soft-amber');
    const { appearance } = make({ [T]: 'cand-lime' });
    expect([appearance.theme(), appearance.palette()]).toEqual(['digikit', 'lime']);
  });

  it('falls back to the defaults for invalid stored values', () => {
    const { appearance } = make({ [T]: 'cand-nothing', [P]: 'bogus' });
    expect([appearance.theme(), appearance.palette()]).toEqual(['digikit', 'lavender']);
    const slate = make({ [T]: 'slate', [P]: 'bogus' }).appearance;
    expect(slate.palette()).toBe('violet');
  });

  it('lists the themes and the palettes with Lavender and Violet first', () => {
    expect(Object.keys(themes)).toEqual(['digikit', 'slate']);
    expect(Object.keys(palettes).slice(0, 2)).toEqual(['lavender', 'violet']);
  });

  it('sets the root attributes before effects that read the selection re-run', () => {
    const storage = fakeStorage();
    const root = document.createElement('html');
    const seenPalette: Array<string | undefined> = [];
    const seenTheme: Array<string | undefined> = [];
    const appearance = createRoot(() => {
      const created = createAppearance(storage, root);
      createEffect(() => {
        created.palette();
        seenPalette.push(root.dataset.palette);
      });
      createEffect(() => {
        created.theme();
        seenTheme.push(root.dataset.theme);
      });
      return created;
    });
    appearance.selectPalette('sand');
    expect(seenPalette.at(-1)).toBe('sand');
    appearance.selectTheme('slate');
    expect(seenTheme.at(-1)).toBe('slate');
  });
});
