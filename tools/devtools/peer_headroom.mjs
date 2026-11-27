#!/usr/bin/env node
// Peer CPU headroom: instructions per frame of the Syntakt peer, idle and with notes playing, from `cf.profile {core: "peer"}`.
// Run: node tools/devtools/peer_headroom.mjs --syx firmware/Syntakt_OS1.42.syx --run-dir out/runs/peer-headroom [--seconds 2] [--notes 4]
// Needs the cf-profile daemon (`uv run python -m tools.emulator.native_emu --daemon --build-only`; DIGI_EMUD names it).
// Writes <run-dir>/peer-idle.json, peer-notes.json and prints one summary. Emulated time only; the run dir is its own (never the live socket).
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { spawnDaemon } from '../../packages/control-client/src/index.ts';

const args = Object.fromEntries(process.argv.slice(2).reduce((a, v, i, all) => (v.startsWith('--') ? [...a, [v.slice(2), all[i + 1]]] : a), []));
const syx = args.syx ?? 'firmware/Syntakt_OS1.42.syx';
const runDir = path.resolve(args['run-dir'] ?? 'out/runs/peer-headroom');
const seconds = Number(args.seconds ?? 2);
const notes = Number(args.notes ?? 4);
const IPS = 132_000_000; // MAIN instructions per emulated second (docs/CONTROL.md midi.in)
const BUDGET = 88_000; // peer instructions per frame

mkdirSync(runDir, { recursive: true });
const daemon = await spawnDaemon({ binary: process.env.DIGI_EMUD, args: [], runDir, timeoutMs: 120_000 });
const c = daemon.client;
const handlerStart = 0x40000934;
const summarize = (name, a) => {
  const rows = (a.pc_samples ?? []).map(([pc, w]) => [Number(pc), w]);
  const frames = a.frames_taken;
  const insn = a.paths.reduce((s, p) => s + (p.instructions ?? 0), 0);
  // PCs at or after the handler entry and below the next 0x1000: a coarse view; the exact split is isr_instructions.
  const top = rows.slice(0, 8).map(([pc, w]) => `${pc.toString(16)}:${w}`);
  return {
    name,
    frames,
    instructions: insn,
    per_frame: frames ? insn / frames : null,
    handler_per_frame: frames ? a.isr_instructions / frames : null,
    outside_handler_per_frame: frames ? (insn - a.isr_instructions) / frames : null,
    isr_max: a.isr_max,
    budget: BUDGET,
    top_pcs: top,
    handler_entry: handlerStart.toString(16),
  };
};
try {
  await c.firmwareLoad({ syx: path.resolve(syx), start: 'cold', force: true, auto_no: true });
  const st = await c.status();
  console.log('dsp mode', st.dsp);
  // The peer starts after MAIN sent its program: step until its frame handler has run, then measure from a cleared profile.
  await c.call('cf.profile', { enable: true, core: 'peer' });
  let waited = 0;
  for (; waited < 120; waited++) {
    await c.step(IPS);
    if ((await c.call('cf.profile', { core: 'peer' })).frames_taken > 100) break;
  }
  console.log(`peer running after ${waited + 1} emulated s`);
  await c.call('cf.profile', { enable: true, core: 'peer' });
  await c.step(Math.round(seconds * IPS));
  const idle = await c.call('cf.profile', { core: 'peer' });
  writeFileSync(path.join(runDir, 'peer-idle.json'), JSON.stringify(idle));
  await c.call('cf.profile', { enable: true, core: 'peer' });
  const bytes = [];
  for (let ch = 0; ch < notes; ch++) bytes.push(0x90 | ch, 60 + ch * 4, 100);
  await c.call('midi.in', { bytes: Buffer.from(bytes).toString('hex'), period: 0 });
  await c.step(Math.round(seconds * IPS));
  const played = await c.call('cf.profile', { core: 'peer' });
  writeFileSync(path.join(runDir, 'peer-notes.json'), JSON.stringify(played));
  console.log(JSON.stringify([summarize('idle', idle), summarize(`notes(${notes})`, played)], null, 1));
} finally {
  await daemon.close();
}
