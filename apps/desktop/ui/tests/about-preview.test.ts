import { expect, test } from 'vitest';
import { aboutPreview } from '../src/shell/about-preview';

test('an empty query leaves About closed and live', () => {
  expect(aboutPreview('')).toEqual({ open: false });
});

test('about=1 opens it', () => {
  expect(aboutPreview('?about=1')).toEqual({ open: true });
});

test('about-still carries the scene time and the wave phase', () => {
  expect(aboutPreview('?about=1&about-still=3.2,0.45')).toEqual({ open: true, still: { t: 3.2, wave: 0.45 } });
  expect(aboutPreview('?about-still=1,-1').still).toEqual({ t: 1, wave: -1 });
});

test('a malformed about-still is ignored', () => {
  expect(aboutPreview('?about=1&about-still=x').still).toBeUndefined();
  expect(aboutPreview('?about=1&about-still=3').still).toBeUndefined();
});
