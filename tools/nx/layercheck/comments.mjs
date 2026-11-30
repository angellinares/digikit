// Comment stripping by the syntax of a file: comments become spaces and line numbers stay.
import { splitlines } from './violation.mjs';

// One left-to-right scan keeps string and character literals whole, so a `//` or `|` inside a string is not a comment.
// Order matters: a comment that starts first hides the quotes inside it.
const SCAN_RUST =
  /(?<raw>\br(?<h>#*)".*?"\k<h>)|(?<str>"(?:\\.|[^"\\])*")|(?<chr>'(?:\\.|[^\\'\n])')|(?<line>\/\/[^\n]*)|(?<block>\/\*.*?\*\/)/gs;
const SCAN_GAS = /(?<str>"(?:\\.|[^"\\\n])*")|(?<line>\|[^\n]*)|(?<block>\/\*.*?\*\/)/gs;

const blank = (...args) => {
  const g = args[args.length - 1];
  const whole = args[0];
  return g.line !== undefined || g.block !== undefined ? whole.replace(/[^\n]/g, ' ') : whole;
};

/**
 * The text with comments blanked, by the syntax of the file: `//` and block comments in C, Rust and SHARC assembly (`.inc` and `.s`
 * under a `dsp` folder: `|` is bit-or there); `|` and block comments in ColdFire gas assembly (`.s`, `.S`, `.inc` elsewhere);
 * `#` in TOML and Python. Quoted strings are kept whole in every syntax.
 */
export function stripComments(text, ext, path = '') {
  if (ext === '.toml' || ext === '.py') {
    return splitlines(text)
      .map((line) => {
        let inStr = null;
        for (let i = 0; i < line.length; i++) {
          const ch = line[i];
          if (inStr) {
            if (ch === inStr) inStr = null;
          } else if (ch === '"' || ch === "'") inStr = ch;
          else if (ch === '#') return line.slice(0, i);
        }
        return line;
      })
      .join('\n');
  }
  if (['.s', '.S', '.inc'].includes(ext) && !path.split('/').includes('dsp')) return text.replace(SCAN_GAS, blank);
  return text.replace(SCAN_RUST, blank);
}
