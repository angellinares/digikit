// The process table: `ps -Ao pid,ppid,pcpu,rss,etime,command` (macOS and Linux) parsed into records, plus the
// questions the status report asks of it. Pure functions over the parsed rows.

// "[[dd-]hh:]mm:ss" in seconds.
export const etimeSeconds = (text) => {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(text.trim());
  if (!m) return 0;
  const [, d = 0, h = 0, min, s] = m;
  return ((Number(d) * 24 + Number(h)) * 60 + Number(min)) * 60 + Number(s);
};

export const parsePs = (text) =>
  text
    .split('\n')
    .map((line) => /^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line))
    .filter(Boolean)
    .map((m) => ({
      pid: Number(m[1]),
      ppid: Number(m[2]),
      cpu: Number(m[3]),
      rssKb: Number(m[4]),
      ageS: etimeSeconds(m[5]),
      command: m[6],
    }));

// `pid` and everything below it.
export const subtree = (procs, pid) => {
  const kids = new Map();
  for (const p of procs) kids.set(p.ppid, [...(kids.get(p.ppid) ?? []), p]);
  const out = [];
  const walk = (id) => {
    const self = procs.find((p) => p.pid === id);
    if (self) out.push(self);
    for (const kid of kids.get(id) ?? []) if (kid.pid !== id) walk(kid.pid);
  };
  walk(pid);
  return out;
};

export const EMULATOR = /(^|\/)digi-emud(-nodsp)?(\s|$)/;
export const isEmulator = (p) => EMULATOR.test(p.command.split(/\s--/)[0]);

// The worktree whose root path appears in the command (the longest root wins), else undefined.
export const laneOf = (command, worktrees) =>
  [...worktrees]
    .sort((a, b) => b.length - a.length)
    .find((root) => command.includes(`${root}/`) || command.endsWith(root) || command.includes(`${root} `));

// A short form of a command for one table cell: the script or program after the interpreter, without the lane path.
export const summarize = (command, worktrees = [], max = 60) => {
  let text = command;
  for (const root of worktrees) text = text.split(`${root}/`).join('');
  text = text.replace(/^\S*\/(node|python3?|uv)\s+(--\S+\s+\S+\s+)*/, '').replace(/\s+/g, ' ');
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};
