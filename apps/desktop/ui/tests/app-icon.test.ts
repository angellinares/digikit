// @vitest-environment happy-dom
import { expect, test } from 'vitest';
import { createRoot, createSignal } from 'solid-js';
import type { Host } from '@digi/workbench-core/host/host.ts';
import { markTokenNames, resolveMark, syncAppIcon } from '../src/app-icon';

test('syncAppIcon re-renders when only the palette changes', async () => {
  const icons: Uint8Array[] = [];
  const host = { shell: { setAppIcon: async (png: Uint8Array) => void icons.push(png) } } as unknown as Host;
  const [theme] = createSignal('digikit');
  const [palette, setPalette] = createSignal('amber');
  const seen: string[] = [];
  const dispose = createRoot((d) => {
    syncAppIcon({
      host,
      root: document.documentElement,
      theme,
      palette,
      render: async () => {
        seen.push(palette());
        return new Uint8Array([seen.length]);
      },
    });
    return d;
  });
  await new Promise((r) => setTimeout(r, 0));
  expect(icons).toHaveLength(1);
  setPalette('soft-sky');
  await new Promise((r) => setTimeout(r, 0));
  expect(icons).toHaveLength(2);
  expect(seen).toEqual(['amber', 'soft-sky']);
  dispose();
});

const svg =
  '<svg><stop style="stop-color: var(--mark-a)"/><path style="fill: var(--mark-b)" d="M0 0"/><g style="stroke: var(--mark-zzz)"/></svg>';

test('resolveMark fills known tokens in stop-color and fill, leaves unknown ones', () => {
  const out = resolveMark(svg, { '--mark-a': '#111', '--mark-b': 'rgb(1, 2, 3)' });
  expect(out).toBe(
    '<svg><stop style="stop-color: #111"/><path style="fill: rgb(1, 2, 3)" d="M0 0"/><g style="stroke: var(--mark-zzz)"/></svg>',
  );
});

test('resolveMark with no tokens returns the SVG unchanged', () => {
  expect(resolveMark(svg, {})).toBe(svg);
});

test('markTokenNames finds every --mark token once', () => {
  expect(markTokenNames(svg + svg)).toEqual(['--mark-a', '--mark-b', '--mark-zzz']);
});
