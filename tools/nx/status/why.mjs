// WHY IDLE: one line from a snapshot. Pure.
const names = (list) => list.map((e) => e.target ?? `pid ${e.pid}`).join(', ');

export const whyIdle = ({ emulators, waiting, runs, other }) => {
  if (waiting.length === 0 && emulators.length > 0) return `tail: ${names(emulators)}`;
  const byIdle = waiting.filter((w) => w.idle !== undefined);
  if (byIdle.length > 0) {
    const head = byIdle[0];
    const load = [...other.build, ...other.busy].sort((a, b) => b.cpu - a.cpu)[0];
    const biggest = load
      ? `; biggest other load: ${load.command} ${load.cpu.toFixed(0)}%${load.lane ? ` in ${load.lane}` : ''}`
      : '; no other load above 50%';
    return `${waiting.length} waiting on the idle check: idle ${head.idle.toFixed(1)} < ${head.needed}${biggest}`;
  }
  if (waiting.length > 0) return `${waiting.length} waiting: ${waiting[0].reason ?? 'no decision recorded yet'}`;
  if (runs.length > 0) return 'no emulators and no waiters: the runs are on tasks that need no slot';
  return 'nothing running';
};
