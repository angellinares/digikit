/** What the URL asks of About, for previews and screenshots: `about=1` opens it, `about-still=<t>,<wave>` freezes one frame. */
export type AboutPreview = { open: boolean; still?: { t: number; wave: number } };

export function aboutPreview(search: string): AboutPreview {
  const params = new URLSearchParams(search);
  const open = params.get('about') === '1';
  const raw = params.get('about-still');
  if (raw === null) return { open };
  const [t, wave] = raw.split(',').map(Number);
  if (t === undefined || wave === undefined || !Number.isFinite(t) || !Number.isFinite(wave)) return { open };
  return { open, still: { t, wave } };
}
