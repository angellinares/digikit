// One snapshot of the machine and its Nx runs. `deps` supplies every outside read (tools/nx/status/system.mjs builds
// the real ones; tests pass fakes), so the classification here is pure.
import { machineSnapshot } from './machine.mjs';
import { readLeftovers, readOtherLoad } from './load.mjs';
import { readLocks } from './locks.mjs';
import { parsePs } from './processes.mjs';
import { readRuns } from './runs.mjs';
import { readHolders, readWaiters } from './slots.mjs';
import { whyIdle } from './why.mjs';

export const takeSnapshot = (deps) => {
  const { io, now, worktrees } = deps;
  const procs = parsePs(deps.ps);
  const emulators = readHolders({ io, dir: deps.slotDir, procs, now });
  const waiting = readWaiters({ io, dir: deps.slotDir, now });
  const runs = readRuns({ io, procs, worktrees });
  const locks = readLocks({ io, dir: deps.benchDir, procs, now });
  const other = readOtherLoad({
    procs,
    worktrees,
    ours: [...emulators.map((e) => e.pid), ...runs.map((r) => r.pid)],
    self: deps.self,
  });
  const leftovers = readLeftovers({ procs });
  const snapshot = {
    at: now,
    machine: machineSnapshot({
      cores: deps.cores,
      load: deps.load,
      busy: deps.busy,
      emulators,
      capacity: deps.capacity,
      reserve: deps.reserve,
    }),
    runs,
    emulators,
    waiting,
    locks,
    other,
    leftovers,
  };
  return { ...snapshot, why: whyIdle(snapshot) };
};
