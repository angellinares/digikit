import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { appendPhaseRecord, phaseLogFile } from '../src/emulator/phase-log.ts';

const dirs: string[] = [];
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase-log-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
const lines = (file: string) =>
  fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));

test('records go to DIGI_PHASE_LOG first, one JSON line each', () => {
  const dir = tmp();
  const file = path.join(dir, 'sub', 'p.jsonl');
  const env = { DIGI_PHASE_LOG: file };
  appendPhaseRecord({ phase: 'a', session: dir }, env, dir);
  appendPhaseRecord({ phase: 'b' }, env, dir);
  expect(lines(file).map((r) => r.phase)).toEqual(['a', 'b']);
});

test('without the env, a record goes to the run dir it names', () => {
  const run = tmp();
  appendPhaseRecord({ phase: 'boot', session: run }, {}, run);
  expect(lines(path.join(run, 'phases.jsonl'))).toEqual([{ phase: 'boot', session: run }]);
});

test('without either, the workspace phases directory is used by pid, and outside a workspace nothing is written', () => {
  const root = tmp();
  fs.writeFileSync(path.join(root, 'pnpm-workspace.yaml'), '');
  const inner = path.join(root, 'a', 'b');
  fs.mkdirSync(inner, { recursive: true });
  expect(phaseLogFile({}, {}, inner)).toBe(path.join(root, 'out', 'regression', 'phases', `${process.pid}.jsonl`));
  expect(phaseLogFile({ session: path.join(root, 'gone') }, {}, inner)).toBe(
    path.join(root, 'out', 'regression', 'phases', `${process.pid}.jsonl`),
  );
  expect(phaseLogFile({}, {}, os.tmpdir())).toBeUndefined();
});
