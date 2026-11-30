import { OLED_WIDTH, oledPixel } from '@digi/workbench-core/oled-frame.ts';

/** The number of lit pixels of `frame` in columns `x0` to `x1` and rows `y0` to `y1` (end excluded; pixel units of the 128 x 64 OLED). */
export function litPixels(frame: Uint8Array, x0: number, x1: number, y0: number, y1: number): number {
  let n = 0;
  for (let y = y0; y < y1; y++)
    for (let x = Math.max(0, x0); x < Math.min(OLED_WIDTH, x1); x++) if (oledPixel(frame, x, y)) n++;
  return n;
}

/** The frame from pixel row `fromRow` down, as a string of 0 and 1 (equal strings are equal pictures): the rows above show a project name, a popup or a machine name by timing. */
export function frameRows(frame: Uint8Array, fromRow: number): string {
  let out = '';
  for (let y = fromRow; y < 64; y++) for (let x = 0; x < OLED_WIDTH; x++) out += oledPixel(frame, x, y) ? '1' : '0';
  return out;
}
