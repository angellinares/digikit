// The Nx task history of one workspace data directory: the newest `<id>-v<N>.db` (older schemas stay beside it).
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function readRunsFrom(dir, sinceMs = 0) {
  if (!existsSync(dir)) return [];
  const version = (name) => Number(/-v(\d+)\.db$/.exec(name)?.[1] ?? -1);
  const file = readdirSync(dir)
    .filter((name) => version(name) >= 0)
    .sort((a, b) => version(b) - version(a))[0];
  if (!file) return [];
  const db = new DatabaseSync(join(dir, file), { readOnly: true });
  try {
    return db
      .prepare(
        `SELECT d.project, d.target, d.configuration, h.hash, h.status, h.code, h.start, h."end" - h.start AS ms
         FROM task_history h JOIN task_details d ON d.hash = h.hash
         WHERE h.status IN ('success', 'failure') AND h.start >= ? ORDER BY h.start`,
      )
      .all(sinceMs)
      .map((row) => ({
        ...row,
        id: `${row.project}:${row.target}${row.configuration ? `:${row.configuration}` : ''}`,
      }));
  } finally {
    db.close();
  }
}
