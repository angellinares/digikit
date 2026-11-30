// One finding of the layer check, and the small text helpers its rules share.

/** `file:line: rule: what is wrong. Instead: what to do.` */
export function violation(where, rule, message, instead) {
  return { where, rule, message, instead, text: `${where}: ${rule}: ${message}. Instead: ${instead}.` };
}

/** Lines of a text the way Python's `str.splitlines` cuts them (a final terminator adds no empty line). */
const BREAKS = new Set([0x0a, 0x0b, 0x0c, 0x0d, 0x1c, 0x1d, 0x1e, 0x85, 0x2028, 0x2029]);
export function splitlines(text) {
  const lines = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (!BREAKS.has(text.charCodeAt(i))) continue;
    lines.push(text.slice(start, i));
    if (text[i] === '\r' && text[i + 1] === '\n') i++;
    start = i + 1;
  }
  if (start < text.length) lines.push(text.slice(start));
  return lines;
}

/** 1-based number of the first line that contains `needle`, or `fallback`. */
export function lineOf(text, needle, fallback = 1) {
  const lines = splitlines(text);
  for (let i = 0; i < lines.length; i++) if (lines[i].includes(needle)) return i + 1;
  return fallback;
}
