import { createSignal } from 'solid-js';
import type { KeyValue } from '@digi/workbench-core/storage.ts';

/** Structure: layout, type and chrome treatments (workbench-core ui/styles/themes). */
export const themes = { digikit: 'Digikit', slate: 'Slate' } as const;
/** Colour, in the order the settings select lists them: the two defaults, the soft ones, then the rest (ui/styles/palettes). */
export const palettes = {
  amber: 'Amber',
  violet: 'Violet',
  'soft-amber': 'Soft amber',
  fog: 'Fog',
  sage: 'Sage',
  lavender: 'Lavender',
  peach: 'Peach',
  tide: 'Tide',
  graphite: 'Graphite',
  phosphor: 'Phosphor',
  solder: 'Solder mask',
  copper: 'Copper',
  signal: 'Signal red',
  oled: 'OLED ice',
  midnight: 'Midnight cyan',
  mint: 'Mint',
  rose: 'Rose',
  sand: 'Sand',
  lime: 'Lime terminal',
  tangerine: 'Tangerine',
} as const;
export type ThemeId = keyof typeof themes;
export type PaletteId = keyof typeof palettes;

/** The palette a theme takes while none has been chosen. */
const defaultPalette: Record<ThemeId, PaletteId> = { digikit: 'amber', slate: 'violet' };

const themeKey = 'digikit.appearance.theme';
const paletteKey = 'digikit.appearance.palette';

function isTheme(value: string | null | undefined): value is ThemeId {
  return typeof value === 'string' && Object.hasOwn(themes, value);
}

function isPalette(value: string | null | undefined): value is PaletteId {
  return typeof value === 'string' && Object.hasOwn(palettes, value);
}

/** Earlier builds stored one combined theme id: `linear` (now Slate with Violet) and `cand-<palette>` (Digikit with that palette). */
function migrate(saved: string | null | undefined): { theme: ThemeId; palette: PaletteId } | undefined {
  if (saved === 'linear') return { theme: 'slate', palette: 'violet' };
  const candidate = saved?.startsWith('cand-') ? saved.slice('cand-'.length) : undefined;
  const palette = candidate === 'amber' ? 'soft-amber' : candidate;
  if (isPalette(palette)) return { theme: 'digikit', palette };
  return undefined;
}

export function createAppearance(storage: KeyValue, root: HTMLElement) {
  const savedTheme = storage.get(themeKey);
  const savedPalette = storage.get(paletteKey);
  const migrated = isTheme(savedTheme) ? undefined : migrate(savedTheme);
  const initialTheme: ThemeId = isTheme(savedTheme) ? savedTheme : (migrated?.theme ?? 'digikit');
  // A chosen palette; undefined while the theme's default applies.
  const initialPalette = isPalette(savedPalette) ? savedPalette : migrated?.palette;
  if (migrated) {
    storage.set(themeKey, migrated.theme);
    if (!isPalette(savedPalette)) storage.set(paletteKey, migrated.palette);
  }

  const [theme, setTheme] = createSignal<ThemeId>(initialTheme);
  const [chosen, setChosen] = createSignal<PaletteId | undefined>(initialPalette);
  const palette = (): PaletteId => chosen() ?? defaultPalette[theme()];
  const apply = () => {
    root.dataset.theme = theme();
    root.dataset.palette = palette();
  };
  apply();

  return {
    theme,
    palette,
    selectTheme(id: string) {
      if (!isTheme(id)) return;
      setTheme(id);
      storage.set(themeKey, id);
      apply();
    },
    selectPalette(id: string) {
      if (!isPalette(id)) return;
      setChosen(id);
      storage.set(paletteKey, id);
      apply();
    },
  };
}

export type Appearance = ReturnType<typeof createAppearance>;
