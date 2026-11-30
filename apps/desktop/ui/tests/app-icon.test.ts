// @vitest-environment happy-dom
import { expect, test } from 'vitest';
import { markTokenNames, resolveMark } from '../src/app-icon';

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
