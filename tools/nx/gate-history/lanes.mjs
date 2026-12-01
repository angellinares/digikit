// Task history across worktrees: the slowest targets by median passing duration, and per run cluster the wall time,
// summed task time, effective parallelism and the tail (the last stretch where one task ran alone).
import { join } from 'node:path';
import { readRunsFrom } from './database.mjs';

// A cluster longer than this is an abandoned run (a laptop asleep, a killed shell), not a measurement.
export const ABANDONED_MS = 2 * 3600_000;

const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

// Median, count and max of the passing runs of each target, slowest median first.
export const slowestByMedian = (runs, top) => {
  const byId = new Map();
  for (const run of runs) if (run.code === 0) byId.set(run.id, [...(byId.get(run.id) ?? []), run.ms]);
  return [...byId]
    .map(([id, list]) => ({ id, median: median(list), runs: list.length, max: Math.max(...list) }))
    .sort((a, b) => b.median - a.median)
    .slice(0, top);
};

// The tasks of one worktree grouped by overlapping time: a task joins the cluster while it starts before the cluster ends.
export const clusters = (runs) => {
  const out = [];
  for (const run of [...runs].sort((a, b) => a.start - b.start)) {
    const end = run.start + run.ms;
    const last = out.at(-1);
    if (last && run.start <= last.end) {
      last.tasks.push(run);
      last.end = Math.max(last.end, end);
    } else out.push({ start: run.start, end, tasks: [run] });
  }
  return out.map((c) => {
    const wall = c.end - c.start;
    const summed = c.tasks.reduce((sum, t) => sum + t.ms, 0);
    return { ...c, wall, summed, parallelism: wall > 0 ? summed / wall : 1, ...tail(c) };
  });
};

// The last moment two tasks were active at once; what ran after it ran alone.
const tail = (cluster) => {
  if (cluster.tasks.length < 2) return { tailMs: 0, tailTasks: [] }; // one task is the whole run, not a tail
  const events = cluster.tasks
    .flatMap((t) => [
      [t.start, 1],
      [t.start + t.ms, -1],
    ])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]); // an end before a start at the same instant
  let active = 0;
  let lastShared = cluster.start;
  for (const [at, delta] of events) {
    if (active >= 2 && delta === -1) lastShared = at;
    active += delta;
  }
  return {
    tailMs: cluster.end - lastShared,
    tailTasks: cluster.tasks.filter((t) => t.start + t.ms > lastShared).map((t) => t.id),
  };
};

// Runs of every worktree: `[{ lane, runs }]`, worktrees without a database skipped.
export const readLanes = (worktrees, sinceMs, read = readRunsFrom) =>
  worktrees.flatMap((lane) => {
    try {
      const runs = read(join(lane, '.nx/workspace-data'), sinceMs);
      return runs.length ? [{ lane, runs }] : [];
    } catch {
      return [];
    }
  });

const sec = (ms) => `${(ms / 1000).toFixed(1)}s`;
const min = (ms) => `${(ms / 60000).toFixed(1)}m`;

export const allLanesReport = (worktrees, sinceMs, top = 10, read) => {
  const lanes = readLanes(worktrees, sinceMs, read);
  const rows = lanes.flatMap((l) => clusters(l.runs).map((c) => ({ lane: l.lane, ...c })));
  const kept = rows.filter((c) => c.wall <= ABANDONED_MS).sort((a, b) => a.start - b.start);
  const dropped = rows.length - kept.length;
  const runs = kept.flatMap((c) => c.tasks);
  const lines = [
    `${lanes.length} worktrees with task history, ${runs.length} task runs${dropped ? ` (${dropped} run clusters over 2 h ignored as abandoned)` : ''}`,
    '',
    `slowest targets by median passing duration (top ${top})`,
  ];
  for (const row of slowestByMedian(runs, top))
    lines.push(
      `  ${sec(row.median).padStart(9)}  runs ${String(row.runs).padStart(3)}  max ${sec(row.max).padStart(9)}  ${row.id}`,
    );
  lines.push('', `latest run clusters (tasks grouped by overlapping time per worktree), newest last`);
  lines.push('  start        lane                      tasks     wall    summed  parallel  tail');
  for (const c of kept.slice(-top * 2)) {
    const lane = c.lane.split('/').pop().slice(0, 24).padEnd(24);
    const when = new Date(c.start).toISOString().slice(5, 16).replace('T', ' ');
    const tailText =
      c.tailMs >= 1000
        ? `${sec(c.tailMs)} alone: ${c.tailTasks.slice(0, 2).join(', ')}${c.tailTasks.length > 2 ? ', ...' : ''}`
        : '-';
    lines.push(
      `  ${when}  ${lane}  ${String(c.tasks.length).padStart(5)}  ${min(c.wall).padStart(7)}  ${min(c.summed).padStart(8)}  ${c.parallelism.toFixed(1).padStart(8)}  ${tailText}`,
    );
  }
  return lines.join('\n');
};
