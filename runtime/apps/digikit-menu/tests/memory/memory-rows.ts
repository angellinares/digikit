/** The rows of SETTINGS > DIGIKIT > MEMORY for a CAPACITY reply: label, ten-character bar (`|` used, `.` free), then a percent or used/limit (`mem_row`, `fill_mem` of menu.c). */
export interface CapEntry {
  used: number;
  limit: number;
}

/** The resources of the page in row order: the CAPACITY kind, the label, and whether the tail is a percent. */
const PAGE: readonly (readonly [string, string, boolean])[] = [
  ['DSP_AREA', 'DSP   ', true],
  ['ARENA', 'CPU   ', true],
  ['MODULES', 'MODS  ', false],
  ['MACHINE_ROWS', 'MACH  ', false],
  ['VOICE_ROWS', 'VOICE ', false],
  ['PARAM_ROWS', 'PARAM ', false],
  ['PAGE_ROWS', 'PAGE  ', false],
];

export function memoryRows(cap: Record<string, CapEntry | undefined>): string[] {
  const rows: string[] = [];
  for (const [kind, label, percent] of PAGE) {
    const e = cap[kind];
    if (!e || e.limit === 0) continue; // a resource the device does not have has no row
    const used = Math.min(e.used, e.limit);
    const full = Math.floor((used * 10) / e.limit);
    const bar = '|'.repeat(full) + '.'.repeat(10 - full);
    rows.push(`${label}${bar} ${percent ? `${Math.floor((used * 100) / e.limit)}%` : `${e.used}/${e.limit}`}`);
  }
  return rows;
}
