// Cross-worktree task history: median ranking, run clusters, parallelism, tails and the 2 h cut, over a temp sqlite db.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { readRunsFrom } from '../gate-history/database.mjs';
import { ABANDONED_MS, allLanesReport, clusters, slowestByMedian } from '../gate-history/lanes.mjs';

const dirs = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const lane = (rows, name = 'v9') => {
  const root = mkdtempSync(join(tmpdir(), 'gate-lanes-'));
  dirs.push(root);
  const data = join(root, '.nx/workspace-data');
  mkdirSync(data, { recursive: true });
  const db = new DatabaseSync(join(data, `abc-${name}.db`));
  db.exec('CREATE TABLE task_details (hash TEXT, project TEXT, target TEXT, configuration TEXT)');
  db.exec('CREATE TABLE task_history (hash TEXT, status TEXT, code INTEGER, start INTEGER, "end" INTEGER)');
  rows.forEach(([id, start, ms, code = 0, status = 'success'], i) => {
    const [project, target] = id.split(':');
    db.prepare('INSERT INTO task_details VALUES (?, ?, ?, NULL)').run(`h${i}`, project, target);
    db.prepare('INSERT INTO task_history VALUES (?, ?, ?, ?, ?)').run(`h${i}`, status, code, start, start + ms);
  });
  db.close();
  return root;
};

const T = 1_000_000;
describe('lanes', () => {
  it('reads the newest schema database and skips cache replays', () => {
    const root = lane([
      ['a:t', T, 1000],
      ['b:t', T, 500, 0, 'local-cache'],
    ]);
    expect(readRunsFrom(join(root, '.nx/workspace-data')).map((r) => r.id)).toEqual(['a:t']);
    expect(readRunsFrom(join(root, 'missing'))).toEqual([]);
  });

  it('ranks by median of passing runs with count and max', () => {
    const runs = [
      { id: 'a:t', code: 0, ms: 1000 },
      { id: 'a:t', code: 0, ms: 9000 },
      { id: 'a:t', code: 0, ms: 3000 },
      { id: 'a:t', code: 1, ms: 99000 },
      { id: 'b:t', code: 0, ms: 2000 },
    ];
    expect(slowestByMedian(runs, 5)).toEqual([
      { id: 'a:t', median: 3000, runs: 3, max: 9000 },
      { id: 'b:t', median: 2000, runs: 1, max: 2000 },
    ]);
  });

  it('groups overlapping tasks, computes parallelism and the tail that ran alone', () => {
    const task = (id, start, ms) => ({ id, start: T + start * 1000, ms: ms * 1000 });
    const found = clusters([task('a', 0, 10), task('b', 2, 8), task('c', 5, 20), task('later', 500, 4)]);
    expect(found).toHaveLength(2);
    expect(found[0]).toMatchObject({ wall: 25000, summed: 38000, tailMs: 15000, tailTasks: ['c'] });
    expect(found[0].parallelism).toBeCloseTo(1.52);
    expect(found[1]).toMatchObject({ wall: 4000, tailMs: 0, tailTasks: [] });
  });

  it('reports every worktree with a database, ignores runs over 2 h and says so', () => {
    const a = lane([
      ['x:t', T, 4000],
      ['y:t', T + 1000, 2000],
    ]);
    const b = lane([['z:t', T, ABANDONED_MS + 1]]);
    const empty = mkdtempSync(join(tmpdir(), 'gate-lanes-'));
    dirs.push(empty);
    const text = allLanesReport([a, b, empty], 0, 5);
    expect(text).toContain('2 worktrees with task history, 2 task runs (1 run clusters over 2 h ignored as abandoned)');
    expect(text).toMatch(/4\.0s .*x:t/);
    expect(text).toContain('alone: x:t');
  });
});
