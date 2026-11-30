// Live launcher runs per worktree: the launcher (tools/nx/nx.mjs) and gate (tools/nx/gate.mjs) processes, matched
// to the run log `out/runs/nx/<stamp>-<pid>.log` that carries the launcher pid, and the task counts of that log.
import { parseRunLog } from '../device-timings.mjs';
import { laneOf, summarize } from './processes.mjs';

export const LAUNCHER = /tools\/nx\/(nx|gate)\.mjs/;

export const readRuns = ({ io, procs, worktrees }) =>
  procs
    .filter((p) => LAUNCHER.test(p.command) && !/\b(status|--help)\b/.test(p.command.split(LAUNCHER)[1] ?? ''))
    // A launcher spawns children of the same kind (gate -> nx): the outermost one is the run.
    .filter((p) => !procs.some((q) => q.pid === p.ppid && LAUNCHER.test(q.command)))
    .map((p) => {
      let lane = laneOf(p.command, worktrees);
      let log;
      for (const root of lane ? [lane] : worktrees) {
        const dir = `${root}/out/runs/nx`;
        const name = (io.readdir(dir) ?? []).find((n) => n.endsWith(`-${p.pid}.log`));
        if (name) {
          lane = root;
          log = `${dir}/${name}`;
          break;
        }
      }
      const tasks = log ? parseRunLog(io.read(log) ?? '', log.split('/').pop()) : undefined;
      const done = tasks?.tasks ?? [];
      return {
        pid: p.pid,
        lane,
        command: summarize(p.command, worktrees),
        ageS: p.ageS,
        log,
        tasks: tasks && {
          ok: done.filter((t) => !t.failed).length,
          fail: done.filter((t) => t.failed).length,
          cached: done.filter((t) => t.cached).length,
        },
      };
    });
