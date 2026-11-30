import { createEffect } from 'solid-js';
import type { Host } from '@digi/workbench-core/host/host.ts';
import mark from '@digi/workbench-core/ui/brand/digikit-mark.svg?raw';

const tokenPattern = /var\((--mark-[a-z0-9-]+)\)/g;

/** Replace each `var(--mark-*)` in the SVG text with the token's value; an unknown token stays as written. */
export function resolveMark(svg: string, tokens: Record<string, string>): string {
  return svg.replace(tokenPattern, (whole, name: string) => tokens[name] ?? whole);
}

/** The names of the `--mark-*` tokens the mark uses. */
export function markTokenNames(svg: string): string[] {
  return [...new Set([...svg.matchAll(tokenPattern)].map((m) => m[1]!))];
}

/** The current values of the mark's tokens on `root`. */
export function markTokens(root: HTMLElement): Record<string, string> {
  const style = getComputedStyle(root);
  const tokens: Record<string, string> = {};
  for (const name of markTokenNames(mark)) {
    const value = style.getPropertyValue(name).trim();
    if (value) tokens[name] = value;
  }
  return tokens;
}

/** Rasterize the SVG to a square PNG. */
export async function renderMarkPng(svg: string, size = 512): Promise<Uint8Array> {
  const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    canvas.getContext('2d')!.drawImage(image, 0, 0, size, size);
    const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
    if (!png) throw new Error('the canvas produced no PNG');
    return new Uint8Array(await png.arrayBuffer());
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Keep the operating system's app icon in the current theme and palette's colours. */
export function syncAppIcon(deps: {
  host: Host;
  root: HTMLElement;
  theme: () => string;
  palette: () => string;
  render?: (svg: string) => Promise<Uint8Array>;
}): void {
  const render = deps.render ?? renderMarkPng;
  createEffect(() => {
    deps.theme();
    deps.palette();
    void (async () => {
      try {
        const png = await render(resolveMark(mark, markTokens(deps.root)));
        await deps.host.shell.setAppIcon(png);
      } catch (e) {
        console.warn('app icon not updated', e);
      }
    })();
  });
}
