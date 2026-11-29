// Reads lcov files and writes the compact coverage summary (out/coverage/summary.md): per project the covered and total lines
// and the percentage, then the largest uncovered source files. Plain text, no colour.
//
//   import { readLcov, summarize } from './coverage-summary.mjs';
import { readFileSync } from 'node:fs';
import { isAbsolute, relative } from 'node:path';

/** Parses lcov text to `Map<file, {covered, total}>` (lines from DA records; paths relative to `root`). */
export const readLcov = (path, root) => {
  const files = new Map();
  let current;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (line.startsWith('SF:')) {
      const file = line.slice(3);
      current = { file: isAbsolute(file) ? relative(root, file) : file, covered: 0, total: 0 };
    } else if (line.startsWith('DA:') && current) {
      current.total += 1;
      if (Number(line.slice(3).split(',')[1]) > 0) current.covered += 1;
    } else if (line === 'end_of_record' && current) {
      const prior = files.get(current.file);
      if (prior) {
        prior.covered = Math.max(prior.covered, current.covered);
        prior.total = Math.max(prior.total, current.total);
      } else files.set(current.file, current);
      current = undefined;
    }
  }
  return files;
};

const pct = (c, t) => (t ? ((100 * c) / t).toFixed(1) : '0.0');

/**
 * One section of the summary. `files` is the Map of readLcov; `projectOf(file)` names the project of a source file, or undefined
 * to leave the file out (tests, dependencies).
 */
export const summarize = (title, files, projectOf, top = 10) => {
  const projects = new Map();
  const sources = [];
  for (const f of files.values()) {
    const name = projectOf(f.file);
    if (!name) continue;
    const p = projects.get(name) ?? { covered: 0, total: 0 };
    p.covered += f.covered;
    p.total += f.total;
    projects.set(name, p);
    sources.push(f);
  }
  const lines = [`## ${title}`, ''];
  for (const [name, p] of [...projects].sort(([a], [b]) => a.localeCompare(b)))
    lines.push(`${name}: ${p.covered}/${p.total} lines ${pct(p.covered, p.total)}%`);
  if (!projects.size) lines.push('no covered source files');
  const gaps = sources
    .filter((f) => f.total > f.covered)
    .sort((a, b) => b.total - b.covered - (a.total - a.covered))
    .slice(0, top);
  if (gaps.length) {
    lines.push('', `largest uncovered files (uncovered/total):`);
    for (const f of gaps) lines.push(`${f.file}: ${f.total - f.covered}/${f.total}`);
  }
  return lines.join('\n') + '\n';
};
