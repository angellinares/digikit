// Windows-paths check: every tracked path can be checked out on Windows.
//
//   node tools/nx/windows-paths.mjs
//
// Windows refuses a file or folder named CON, PRN, AUX, NUL, COM1-COM9 or LPT1-LPT9, with any extension and in any case
// (`aux.rs` too), a name that ends in a dot or a space, and the characters < > : " | ? * and backslash. Git for Windows then
// stops the whole checkout ("invalid path"), so one such file blocks every Windows clone of the repository. Exit 1 and the
// offending paths on failure.
import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/is;
const BAD_CHARS = /[<>:"|?*\\]/;

/** Why Windows refuses this one path component, or undefined. */
export function windowsProblem(name) {
  if (RESERVED.test(name)) return 'reserved device name';
  if (name.endsWith('.') || name.endsWith(' ')) return 'ends in a dot or a space';
  if (BAD_CHARS.test(name)) return 'character Windows does not allow';
  return undefined;
}

/** `path: reason` for each path with a refused component (the first one found per path). */
export function badPaths(paths) {
  const bad = [];
  for (const path of paths) {
    for (const part of path.split('/')) {
      const why = windowsProblem(part);
      if (why) {
        bad.push(`${path}: ${why}`);
        break;
      }
    }
  }
  return bad;
}

function main() {
  const out = execFileSync('git', ['ls-files', '-z'], { cwd: root, maxBuffer: 1 << 28 }).toString('utf8');
  const bad = badPaths(out.split('\0').filter(Boolean));
  if (bad.length > 0) {
    console.log('rename these paths, Windows cannot check them out:\n' + bad.join('\n'));
    process.exit(1);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
