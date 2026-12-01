// benchlock holders (`out/.benchlock.d/<pid>.<n>.json` of the main checkout). Dead pids are skipped, never deleted:
// `benchlock status` removes them, and this report only reads. A process running a benchlock command without a sidecar
// (the sidecar appears after the lock is taken) is waiting.
import { subtree } from './processes.mjs';

export const readLocks = ({ io, dir, procs, now }) => {
  const holders = (io.readdir(dir) ?? [])
    .filter((name) => name.endsWith('.json'))
    .flatMap((name) => {
      try {
        const info = JSON.parse(io.read(`${dir}/${name}`) ?? '');
        return io.alive(info.pid)
          ? [{ pid: info.pid, mode: info.mode, label: info.label, ageS: Math.max(0, now / 1000 - info.start) }]
          : [];
      } catch {
        return [];
      }
    })
    .sort((a, b) => b.ageS - a.ageS);
  const held = new Set(holders.flatMap((h) => subtree(procs, h.pid).map((p) => p.pid)));
  const waiting = procs
    .filter((p) => /tools\.devtools\.benchlock\b/.test(p.command) && !held.has(p.pid) && !/\bstatus\b/.test(p.command))
    .map((p) => ({ pid: p.pid, ageS: p.ageS, command: p.command }));
  return { holders, waiting };
};
