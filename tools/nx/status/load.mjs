// Load that is not ours, and what is left behind. Only reports; nothing here kills a process.
import { isEmulator, laneOf, subtree, summarize } from './processes.mjs';

export const BUSY_CPU = 50;
const BUILD = /(^|\/)(cargo|rustc)(\s|$)/;
const NX_DAEMON = /nx\/(dist\/)?src\/daemon/;
const DEVRELOAD = /run-devreload-/;

// cargo and rustc, and any other process above BUSY_CPU percent, apart from the processes below the slot holders and
// launcher runs (`ours`: pids of those roots).
export const readOtherLoad = ({ procs, worktrees, ours, self }) => {
  const mine = new Set(ours.flatMap((pid) => subtree(procs, pid).map((p) => p.pid)));
  mine.add(self);
  const rows = procs
    .filter((p) => !mine.has(p.pid))
    .map((p) => ({
      pid: p.pid,
      cpu: p.cpu,
      lane: laneOf(p.command, worktrees),
      command: summarize(p.command, worktrees, 50),
      build: BUILD.test(p.command.split(/\s/)[0]),
    }));
  return {
    build: rows.filter((r) => r.build).sort((a, b) => b.cpu - a.cpu),
    busy: rows
      .filter((r) => !r.build && r.cpu > BUSY_CPU && !/^(ps|ps\s)/.test(r.command))
      .sort((a, b) => b.cpu - a.cpu),
  };
};

// Emulators with no parent (PPID 1) and no CPU use: run dirs the patchkit dev reload keeps on purpose, and orphans.
// Nx daemons (one per worktree) with their memory.
export const readLeftovers = ({ procs }) => {
  const idle = procs.filter((p) => isEmulator(p) && p.ppid === 1 && p.cpu === 0);
  const row = (p) => ({ pid: p.pid, ageS: p.ageS, rssKb: p.rssKb });
  const daemons = procs.filter((p) => NX_DAEMON.test(p.command) && p.ppid === 1);
  return {
    devreload: idle.filter((p) => DEVRELOAD.test(p.command)).map(row),
    orphans: idle.filter((p) => !DEVRELOAD.test(p.command)).map(row),
    daemons: daemons.map((p) => ({ ...row(p), lane: p.command.match(/(\/\S+?)\/node_modules\//)?.[1] })),
  };
};
