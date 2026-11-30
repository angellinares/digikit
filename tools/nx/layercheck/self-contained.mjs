// Rule `self-contained`: no tracked file outside a user content module's own directory (modules/<kind>/AUTHOR/NAME) names its id (`AUTHOR/NAME`)
// or its path (`<kind>/AUTHOR/NAME`). Allowed: docs/**, any *.md, .agents/**, the fixtures (tests/fixtures/modules) and a module with `host = true`
// in [module] (the workbench speaks its protocol).
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { rel } from './modules.mjs';
import { splitlines, violation } from './violation.mjs';

// Files that may name any module: documentation, agent notes and the fixtures.
const SC_ALLOWED_PREFIXES = ['docs/', '.agents/', 'tests/fixtures/modules/'];
// The device-literal and fixed-wait baselines list file paths, among them module directories.
const SC_PATH_LISTS = ['tools/nx/device-literals.baseline.json', 'tools/nx/fixed-waits.baseline.json'];
// Generated lockfiles list every workspace package by path (generated file).
const SC_GENERATED = ['pnpm-lock.yaml'];
// Runtime integration acceptance uses shipped modules as fixtures. Only this test and the runtimeAcceptance metadata may name them; runtime implementation may not.
const SC_RUNTIME_TEST = 'runtime/core/tests/capacity/inferred/inferred-needs.device.test.ts';
const SC_RUNTIME_PROJECT = 'runtime/core/tests/capacity/inferred/project.json';
const SC_SKIP_DIRS = new Set(['.git', 'out', 'node_modules', 'target', 'firmware', '.venv', 'dist']);
const SC_HINT =
  "move the test or model into the module's tests/ directory, use a fixture module (tests/fixtures/modules), or write a placeholder (<author/name>) in help text";

const isFile = (p) => {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
};

/** Tracked files (`git ls-files`); outside a git repository, every file except build output. */
function trackedFiles(root) {
  const done = spawnSync('git', ['-C', root, 'ls-files', '-z'], { maxBuffer: 1 << 28 });
  if (done.status === 0) {
    const names = done.stdout.toString('utf8').split('\0').filter(Boolean);
    if (names.length > 0) return names.filter((n) => isFile(join(root, n)));
  }
  const out = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (
        isFile(p) &&
        !rel(root, p)
          .split('/')
          .some((part) => SC_SKIP_DIRS.has(part))
      )
        out.push(rel(root, p));
    }
  };
  walk(root);
  return out.sort();
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The end of the JSON value that starts at `start` of `text` (Python's `JSONDecoder.raw_decode`). */
function jsonValueEnd(text, start) {
  const c = text[start];
  if (c === '"' || c === '{' || c === '[') {
    let depth = 0;
    let inString = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (ch === '\\') i++;
        else if (ch === '"') {
          inString = false;
          if (depth === 0) return i + 1;
        }
      } else if (ch === '"') inString = true;
      else if (ch === '{' || ch === '[') depth++;
      else if (ch === '}' || ch === ']') {
        depth--;
        if (depth === 0) return i + 1;
      }
    }
    throw new Error('unterminated JSON value');
  }
  const m = /^[^\s,\]}]+/.exec(text.slice(start));
  if (!m) throw new Error('no JSON value');
  return start + m[0].length;
}

/** `{ file, line, module, dir }` for every mention of a user module outside its directory. */
function hits(root, mods) {
  const users = mods.map((m) => [m, rel(root, m.dir)]).filter(([m, r]) => r.startsWith('modules/') && !m.mod.host);
  const pats = users.map(([m, d]) => {
    const names = [...new Set([m.id, d.slice('modules/'.length)])].sort();
    return [m, d, new RegExp(`(?<![\\p{L}\\p{N}_.-])(?:${names.map(escapeRe).join('|')})(?![\\p{L}\\p{N}_-])`, 'u')];
  });
  const out = [];
  for (const f of trackedFiles(root)) {
    if (
      f.endsWith('.md') ||
      SC_ALLOWED_PREFIXES.some((p) => f.startsWith(p)) ||
      [SC_RUNTIME_TEST, ...SC_PATH_LISTS, ...SC_GENERATED].includes(f)
    )
      continue;
    const data = readFileSync(join(root, f));
    if (data.subarray(0, 4096).includes(0)) continue;
    let text = data.toString('utf8');
    if (f === SC_RUNTIME_PROJECT) {
      const acceptance = /"runtimeAcceptance"\s*:\s*/.exec(text);
      if (acceptance) {
        const start = acceptance.index + acceptance[0].length;
        const end = jsonValueEnd(text, start);
        // Preserve line numbers and check all fields outside acceptance.
        text = text.slice(0, start) + text.slice(start, end).replace(/[^\n]/g, ' ') + text.slice(end);
      }
    }
    const lines = splitlines(text);
    for (const [m, d, pat] of pats) {
      if (f.startsWith(`${d}/`)) continue;
      lines.forEach((line, i) => {
        if (pat.test(line)) out.push({ file: f, line: i + 1, module: m, dir: d });
      });
    }
  }
  return out;
}

export function checkSelfContained(root, mods) {
  return hits(root, mods).map((h) =>
    violation(`${h.file}:${h.line}`, 'self-contained', `${h.module.id} named outside ${h.dir}`, SC_HINT),
  );
}
