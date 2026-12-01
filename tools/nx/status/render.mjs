// The text of a snapshot. Layout only; every figure was decided in the snapshot.
const dur = (s) => {
  const t = Math.round(s ?? 0);
  if (t >= 3600) return `${Math.floor(t / 3600)}h${String(Math.floor((t % 3600) / 60)).padStart(2, '0')}m`;
  if (t >= 60) return `${Math.floor(t / 60)}m${String(t % 60).padStart(2, '0')}s`;
  return `${t}s`;
};
const lane = (path) => (path ? path.split('/').pop() : '?');
const table = (rows) => {
  if (rows.length === 0) return ['  none'];
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => String(r[i]).length)));
  return rows.map(
    (r) =>
      `  ${r
        .map((c, i) => String(c).padEnd(widths[i]))
        .join('  ')
        .trimEnd()}`,
  );
};
const mb = (kb) => Math.round(kb / 1024);

export const render = (s) => {
  const { machine: m } = s;
  const time = new Date(s.at).toTimeString().slice(0, 8);
  const busy = m.busy.p === undefined ? '' : ` (P ${m.busy.p}%, E ${m.busy.e}%)`;
  const split = m.cores.efficiency > 0 ? ` (${m.cores.performance} P + ${m.cores.efficiency} E)` : '';
  const out = [
    `digikit status ${time}  ${m.cores.total} cores${split}  load ${m.load.toFixed(1)}  busy ${m.busy.overall}%${busy}`,
    `emulator budget ${m.emulatorCores.used}/${m.emulatorCores.budget} cores in use  (reserve ${m.reserve} cores)  admit: idle >= ${m.admit.zero} for zero, ${m.admit.sharc} for coupled`,
    '',
    'RUNS        lane / command / age / tasks ok fail cached',
    ...table(
      s.runs.map((r) => [
        lane(r.lane),
        r.command,
        dur(r.ageS),
        r.tasks ? `${r.tasks.ok} ok ${r.tasks.fail} fail ${r.tasks.cached} cached` : 'no log',
      ]),
    ),
    'EMULATORS   slot lane target mode cores cpu age last-pass',
    ...table(
      s.emulators.map((e) => [
        e.slot.replace('slot-', '#'),
        lane(e.lane),
        e.target ?? '?',
        e.mode,
        e.cores,
        `${e.cpu.toFixed(0)}%`,
        dur(e.ageS),
        e.lastPassS === undefined ? '-' : `${dur(e.lastPassS)}${e.over ? ` ⚠ over by ${dur(e.overByS)}` : ''}`,
      ]),
    ),
    'WAITING     lane target mode cores waited reason',
    ...table(s.waiting.map((w) => [lane(w.lane), w.target ?? '?', w.mode, w.cores, dur(w.waitedS), w.reason ?? '-'])),
    'LOCKS       benchlock holders and waiters',
    ...table([
      ...s.locks.holders.map((h) => ['holds', h.mode, h.label ?? '', `pid ${h.pid}`, dur(h.ageS)]),
      ...s.locks.waiting.map((w) => ['waits', '', w.command.slice(0, 60), `pid ${w.pid}`, dur(w.ageS)]),
    ]),
    'OTHER LOAD  cargo/rustc, other processes above 50%',
    ...table(
      [...s.other.build, ...s.other.busy].map((p) => [`${p.cpu.toFixed(0)}%`, p.command, lane(p.lane), `pid ${p.pid}`]),
    ),
    'LEFTOVERS   idle digi-emud with PPID 1, Nx daemons',
  ];
  const l = s.leftovers;
  const total = (list) => mb(list.reduce((sum, p) => sum + p.rssKb, 0));
  out.push(
    `  devreload (kept on purpose): ${l.devreload.length}, ${total(l.devreload)} MB`,
    `  orphans: ${l.orphans.length}, ${total(l.orphans)} MB${l.orphans.length ? `  pids ${l.orphans.map((p) => p.pid).join(' ')}` : ''}`,
    `  Nx daemons: ${l.daemons.length}, ${(total(l.daemons) / 1024).toFixed(1)} GB`,
    '',
    `WHY IDLE    ${s.why}`,
  );
  return out.join('\n');
};
