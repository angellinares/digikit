// `--boundary-report`: the crossings of the resident/package boundary (rules boundary-hook, boundary-table, boundary-abi) with counts per rule and file.
import { checkResidentBoundary } from './resident-boundary.mjs';

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** The report as lines of text (the violations, then the counts). */
export function boundaryReport(root) {
  const found = checkResidentBoundary(root);
  const lines = found.map((v) => v.text);
  const byRule = new Map();
  const byFile = new Map();
  for (const v of found) {
    byRule.set(v.rule, (byRule.get(v.rule) ?? 0) + 1);
    const key = JSON.stringify([v.rule, v.where.slice(0, v.where.lastIndexOf(':'))]);
    byFile.set(key, (byFile.get(key) ?? 0) + 1);
  }
  lines.push('', 'per rule:');
  for (const [k, n] of [...byRule].sort((a, b) => cmp(a[0], b[0]))) lines.push(`  ${k}: ${n}`);
  lines.push('per file:');
  const files = [...byFile].map(([key, n]) => [...JSON.parse(key), n]);
  files.sort((a, b) => cmp(a[0], b[0]) || b[2] - a[2] || cmp(a[1], b[1]));
  for (const [rule, file, n] of files) lines.push(`  ${rule} ${String(n).padStart(4)} ${file}`);
  return lines;
}
