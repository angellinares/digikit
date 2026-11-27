// The offline commands of wb (tools/devtools/wb.mjs): address names, module DSP analysis and profiles. Everything goes through
// apps/web/public/dkprof.wasm (packages/dkprof, loaded by packages/dk-session/src/dkprof.ts): the code the workbench uses. No child process.
//
//     wb [--format json|text] addrmap lookup ADDR... [--map F]... [--image X.syx] [--loads F | --snapshot F] [--load ID=BASE] [--dsp-base ID=PC] [--cpu cf|sharc] [--ret]
//     wb [--format json|text] module analyse MODULE.dkm DSP.dko.json
//     wb [--format json|text] profile report FILE [--run-id ID] [--top N] [--map F]... [--image X.syx] [--loads F] [--analyse ID=MODULE.dkm:DSP.dko.json]...
//     wb [--format json|text] profile report FILE --peer-frames devices/D.toml   (a `record --cpu peer` file: instructions per frame in the frame handler and outside it)
//     wb profile calibrate fit --device D.json... --model E.json... --out cal.json [--block-cycles N] [--model-id ID]   (device and model captures of the same cases: docs/INSTRUMENTATION.md "Calibration")
//     wb [--format json|text] profile calibrate report cal.json [--model-profile FILE]    (--calibration FILE on `profile report` adds the estimate to a model profile's DSP rows)
//     wb profile calibrate run --profile NAME|FILE [--out DIR]   (the capture runner: tools/devtools/wb_calibrate.mjs, docs/INSTRUMENTATION.md "Calibration runs")
//     wb profile record --seconds N --out FILE [--image X.syx] [--run-dir DIR] [--since-boot] [--cpu cf|sharc]
//     wb [--port SUB] [--bin PATH] profile spans [--start|--stop|--reset] [--out FILE]   (a device command, run from wb.mjs: profSpans; --start resets the counters, then starts)
//
// `record` starts `cf.profile`, waits N seconds and reads the counters; `--since-boot` skips the start and the wait and reads the counters since an earlier `cf.profile {enable: true}` (the state of a paused emulator).
// `--cpu sharc` records `sharc.profile` (the daemon needs the `sharc-profile` cargo feature): it starts the DSP counting, waits N seconds and reads it;
// `--since-boot` skips the start and the wait and reads what the counting has gathered since a `sharc.profile {enable: true}` (a paused emulator).
// `--analyse ID=MODULE.dkm:DSP.dko.json` adds the static analysis of a module's DSP code to `report`: SHARC counters are also added per loop.
//
// ADDR is a number (decimal or 0x hex), or `cpu:number` (`sharc:0xb80105`). A map is a `.addrmap.json` (docs/ADDRMAP.md); `--image X.syx` adds
// the ship map `X.addrmap.json` beside the image. `--loads` is a load table JSON; `--snapshot` a JSON object of runtime symbol to hex bytes.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { DkProf } from '../../packages/dk-session/src/dkprof.ts';
import {
  readProfileHotspots,
  resolveProfileHotspots,
  verifiedProfileMaps,
} from '../../packages/workbench-core/src/profile/hotspots.ts';
import { SPAN_PHASES } from '../../packages/dk-session/src/gen_proto.ts';
import { expandCaptures, observedDispatch } from '../../packages/workbench-core/src/profile/calibration-view.ts';
import { formatSpanShare, readSpanSummary } from '../../packages/workbench-core/src/profile/span-summary.ts';
import { readTrace } from '../../packages/workbench-core/src/profile/trace.ts';
import {
  buildProfile,
  cfPart,
  runId,
  sharcPart,
  spansPart,
} from '../../packages/workbench-core/src/profile/profile-artifact.ts';

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    console.error(`wb: ${file}: ${e.message}`);
    process.exit(1);
  }
}

/** A fit input file: one dk.profile/1, or the captures of a dk.calcaptures/1 file (the pane's "Save run"). */
function readCaptures(file, side) {
  try {
    return expandCaptures(readJson(file), side, file);
  } catch (e) {
    // the message names the file already (expandCaptures)
    console.error(`wb: ${e.message}`);
    process.exit(1);
  }
}

export async function loadProf(root, fail) {
  const wasm = path.join(root, 'apps/web/public/dkprof.wasm');
  if (!existsSync(wasm)) fail('apps/web/public/dkprof.wasm is missing (run: mise run wasm:dkprof)', 1);
  return DkProf.create(Uint8Array.from(readFileSync(wasm)));
}

function mapsOf(opts) {
  const files = [...(opts.map ?? [])];
  if (opts.image) files.push(opts.image.replace(/\.syx$/, '') + '.addrmap.json');
  return files.map((f) => {
    const map = readJson(f);
    const review = map.review;
    delete map.review;
    if (
      typeof review?.file === 'string' &&
      path.basename(review.file) === review.file &&
      /\.html?$/i.test(review.file) &&
      Array.isArray(review.entries) &&
      typeof review.html_sha256 === 'string'
    ) {
      const html = path.resolve(path.dirname(f), review.file);
      try {
        if (sha256(html) === review.html_sha256) map.review = { ...review, path: html };
      } catch {
        // An absent or unreadable catalog still leaves valid function names.
      }
    }
    return map;
  });
}

function parseAddr(text, defaultCpu, fail) {
  const [cpu, num] = text.includes(':') ? text.split(':') : [defaultCpu, text];
  if (cpu !== 'cf' && cpu !== 'sharc') fail(`bad CPU in ${text} (cf or sharc)`);
  const addr = Number(num);
  if (!Number.isSafeInteger(addr) || addr < 0) fail(`bad address ${text}`);
  return { cpu, addr };
}

function hexPair(spec, what, fail) {
  const at = spec.indexOf('=');
  if (at < 0) fail(`${what} ID=HEX`);
  return [spec.slice(0, at), Number(`0x${spec.slice(at + 1).replace(/^0x/, '')}`)];
}

/** Print an answer: the whole JSON, or the `text` view the wasm made. */
function show(answer, format) {
  if (format === 'json') console.log(JSON.stringify(answer));
  else process.stdout.write(answer.text);
}

export async function profCommand({ cmd, sub, rest, opts, root, fail }) {
  const format = opts.format ?? 'text';
  if (format !== 'json' && format !== 'text') fail('--format is json or text');
  const prof = cmd === 'profile' && sub === 'record' ? null : await loadProf(root, fail);
  if (cmd === 'addrmap' && sub === 'lookup') {
    if (rest.length === 0) fail('addrmap lookup ADDR... [--map F]...');
    const maps = mapsOf(opts);
    if (maps.length === 0) fail('addrmap lookup needs a map: --map F or --image X.syx');
    const req = { maps, addrs: rest.map((a) => parseAddr(a, opts.cpu ?? 'cf', fail)), ret: Boolean(opts.ret), format };
    if (opts.loads) req.loads = readJson(opts.loads);
    if (opts.snapshot) req.snapshot = readJson(opts.snapshot);
    for (const l of opts.load ?? []) {
      const [id, base] = hexPair(l, '--load', fail);
      (req.loads ??= { modules: [] }).modules.push({ id, base });
    }
    for (const d of opts['dsp-base'] ?? []) {
      const [id, pc] = hexPair(d, '--dsp-base', fail);
      (req.dsp_base ??= {})[id] = pc;
    }
    show(prof.addrLookup(req), format);
    return 0;
  }
  if (cmd === 'module' && sub === 'analyse') {
    if (rest.length !== 2) fail('module analyse MODULE.dkm DSP.dko.json');
    const [dkm, dko] = rest.map((f) => Uint8Array.from(readFileSync(f)));
    show(prof.moduleAnalyse(dkm, dko, format === 'text'), format);
    return 0;
  }
  if (cmd === 'profile' && sub === 'report') {
    if (rest.length !== 1) fail('profile report FILE [--run-id ID] [--top N]');
    const doc = readJson(rest[0]);
    const bundle = doc?.schema === 'dk.calcaptures/1';
    const captures = expandCaptures(doc, undefined, rest[0]);
    if (!captures.length) fail('capture set has no runs');
    const selected = opts['run-id'];
    const profiles = selected === undefined ? captures : captures.filter((capture) => capture?.run?.id === selected);
    if (!profiles.length) fail(`no capture with run ID ${selected}`);
    if (selected !== undefined && profiles.length > 1) fail(`capture has multiple runs with ID ${selected}`);
    if (profiles.length > 1 && (opts.calibration || opts.loads || opts.analyse?.length))
      fail('--calibration, --loads and --analyse require --run-id when reporting on a capture set');
    const reports = profiles.map((profile) => reportProfile(prof, opts, format, profile, fail));
    if (format === 'json' && bundle && selected === undefined) console.log(JSON.stringify({ captures: reports }));
    else for (const report of reports) show(report, format);
    return 0;
  }
  if (cmd === 'profile' && sub === 'calibrate') return calibrate({ prof, rest, opts, format, fail });
  if (cmd === 'profile' && sub === 'record') return record({ opts, root, fail });
  fail(
    'usage: wb addrmap lookup | module analyse | profile report | profile record | profile spans (see tools/devtools/wb_prof.mjs)',
  );
}

function reportProfile(prof, opts, format, profile, fail) {
  const top = opts.top === undefined ? undefined : Number(opts.top);
  const evidence = readProfileHotspots(profile, top);
  const maps = mapsOf(opts);
  const verified = new Set(verifiedProfileMaps(evidence, maps));
  // Existing aggregate reports can use an explicit module map for captures that predate pack hashes.
  // Navigable hotspot evidence below always requires a matching pack hash.
  const reportMaps = evidence.sha256
    ? maps.filter((map) => verified.has(map) || (map.kind === 'module' && !evidence.moduleHashes.length))
    : [...verified, ...maps];
  const req = { profile, maps: reportMaps, format, analyses: evidence.rig?.analyses };
  if (top !== undefined) req.top = top;
  if (opts.loads) req.loads = readJson(opts.loads);
  if (opts.analyse?.length) req.analyses = { ...req.analyses };
  for (const spec of opts.analyse ?? []) {
    const at = spec.indexOf('=');
    const [dkm, dko] = (at < 0 ? '' : spec.slice(at + 1)).split(':');
    if (at < 0 || !dkm || !dko) fail('--analyse ID=MODULE.dkm:DSP.dko.json');
    (req.analyses ??= {})[spec.slice(0, at)] = prof.moduleAnalyse(
      Uint8Array.from(readFileSync(dkm)),
      Uint8Array.from(readFileSync(dko)),
    );
  }
  const rep = prof.profileReport(req);
  const hotspots =
    format === 'json'
      ? resolveProfileHotspots(
          {
            ...evidence,
            loads: req.loads ? { modules: [...(evidence.loads?.modules ?? []), ...req.loads.modules] } : evidence.loads,
          },
          maps,
          prof,
        )
      : undefined;
  if (hotspots) rep.hotspots = hotspots;
  const dispatch = observedDispatch(profile);
  if (format === 'json' && dispatch.length) rep.dispatch = dispatch;
  const spans = readSpanSummary(profile);
  const trace = readTrace(profile)?.trace;
  if (format === 'json') {
    if (spans) rep.spans = spans;
    if (trace)
      rep.trace = { hz: trace.hz, events: trace.events.length, dropped: trace.dropped, markers: trace.markers };
  } else {
    for (const row of dispatch) {
      const label = [row.module, row.route, 'row ' + row.row].filter(Boolean).join(' · ');
      rep.text += `${label}    ${row.calls} calls    max ${row.max_block} ${row.unit ?? 'units'}/block\n`;
    }
    if (spans) {
      rep.text += 'Main CPU spans (recorded window)\n';
      const us = (n) => (n === undefined ? '—' : n.toFixed(2) + ' µs');
      for (const row of spans.rows) {
        rep.text += `  ${row.name}    ${row.calls ?? '—'} calls    total ${us(row.totalUs)}    max ${us(row.maxUs)}    ${formatSpanShare(row.share)}\n`;
      }
    }
    if (trace) rep.text += `Main CPU trace: ${trace.events.length} retained events, ${trace.dropped} dropped\n`;
  }
  if (opts['peer-frames']) {
    const frames = peerFrames(profile, opts['peer-frames'], fail);
    if (format === 'json') rep.peer_frames = frames;
    else rep.text += formatPeerFrames(frames);
  }
  if (opts.calibration) {
    const cal = readJson(opts.calibration);
    const est = prof.calibrateReport({ calibration: cal, profile: req.profile, estimate_only: true, format });
    if (format === 'json') rep.estimate = est.estimate;
    else rep.text += est.text;
  }
  return rep;
}

/**
 * `--peer-frames devices/D.toml`: the frame split of a peer recording. The frame is `frame_samples` at `sample_rate`
 * (`[emulator.peer_audio]`) of emulated time at `instructions_per_second` (`[emulator]`) of the device; the recording gives the
 * instructions in the frame handler (`peer.isr_instructions`) and in all (the stepped instructions of the paths) over `peer.frames_taken` frames.
 */
function peerFrames(profile, deviceFile, fail) {
  const emu = parseToml(readFileSync(deviceFile, 'utf8')).emulator;
  const ips = emu?.instructions_per_second;
  const audio = emu?.peer_audio;
  if (!(ips > 0) || !(audio?.sample_rate > 0) || !(audio?.frame_samples > 0))
    fail(`${deviceFile}: no [emulator] instructions_per_second and [emulator.peer_audio] sample_rate, frame_samples`);
  const metric = (name) => profile.metrics?.find((m) => m.name === name)?.value;
  const [frames, isr, isrMax] = ['frames_taken', 'isr_instructions', 'isr_max'].map((k) => metric(`peer.${k}`));
  // Stepped instructions: the peer profile samples every instruction, so the paths hold them exactly (`peer.icount` is not this count).
  const stepped = (profile.metrics ?? [])
    .filter((m) => /^path\..*\.instructions$/.test(m.name))
    .reduce((sum, m) => sum + m.value, 0);
  if (isr === undefined || !(frames > 0))
    fail('the profile has no peer.* metrics or no frames: record it with --cpu peer');
  const frameInsn = (ips * audio.frame_samples) / audio.sample_rate;
  const rows = (profile.raw ?? []).filter((r) => r.series === 'peer_pc').sort((a, b) => b.count - a.count);
  return {
    frames,
    frame_instructions: frameInsn,
    per_frame: stepped / frames,
    handler_per_frame: isr / frames,
    handler_share: isr / frames / frameInsn,
    outside_per_frame: (stepped - isr) / frames,
    outside_share: (stepped - isr) / frames / frameInsn,
    isr_max: isrMax,
    top_pcs: rows.slice(0, 3).map((r) => ({ pc: `0x${r.addr.toString(16)}`, share: r.count / stepped })),
  };
}

function formatPeerFrames(f) {
  const n = (v) => Math.round(v).toLocaleString('en-US');
  const pct = (v) => `${(v * 100).toFixed(1)} %`;
  return (
    `Peer frames: ${n(f.frames)} frames of ${n(f.frame_instructions)} instructions (${n(f.per_frame)} stepped per frame)\n` +
    `  frame handler  ${n(f.handler_per_frame)} per frame  ${pct(f.handler_share)}  (largest run ${n(f.isr_max)})\n` +
    `  outside        ${n(f.outside_per_frame)} per frame  ${pct(f.outside_share)}\n` +
    f.top_pcs.map((r) => `  pc ${r.pc}  ${pct(r.share)} of the instructions\n`).join('')
  );
}

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

/** `profile calibrate fit | report`: the fit of device against model profiles, in Rust (dkprof::calibrate), and its views. */
function calibrate({ prof, rest, opts, format, fail }) {
  const [what, ...args] = rest;
  if (what === 'fit') {
    const dev = opts['device-files'] ?? [];
    const mdl = opts.model ?? [];
    if (args.length || dev.length === 0 || mdl.length === 0 || !opts.out)
      fail(
        'profile calibrate fit --device D.json... --model E.json... --out cal.json [--block-cycles N] [--model-id ID]',
      );
    const req = {
      device: dev.flatMap((f) => readCaptures(f, 'dev')),
      model: mdl.flatMap((f) => readCaptures(f, 'emu')),
      sources: [
        ...dev.map((f) => ({ role: 'device', file: path.basename(f), sha256: sha256(f) })),
        ...mdl.map((f) => ({ role: 'model', file: path.basename(f), sha256: sha256(f) })),
      ],
    };
    if (opts['block-cycles'] !== undefined) req.block_cycles = Number(opts['block-cycles']);
    if (opts['model-id'] !== undefined) req.model_id = opts['model-id'];
    let cal;
    try {
      cal = prof.calibrateFit(req);
    } catch (e) {
      fail(e.message, 1);
    }
    writeFileSync(opts.out, `${JSON.stringify(cal, null, 2)}\n`);
    if (format === 'json') console.log(JSON.stringify(cal));
    else process.stdout.write(prof.calibrateReport({ calibration: cal, format: 'text' }).text);
    // json mode: stdout is only the JSON
    (format === 'json' ? console.error : console.log)(
      `${opts.out}: ${cal.dsp?.pairs.length ?? 0} DSP pairs, ${cal.cf?.pairs.length ?? 0} ColdFire pairs, ${cal.refused.length} refused`,
    );
    return 0;
  }
  if (what === 'report') {
    if (args.length !== 1) fail('profile calibrate report cal.json [--model-profile FILE]');
    const req = { calibration: readJson(args[0]), format };
    if (opts['model-profile']) req.profile = readJson(opts['model-profile']);
    show(prof.calibrateReport(req), format);
    return 0;
  }
  return fail('usage: wb profile calibrate fit | report | run');
}

/** `profile spans`: the runtime span counters of a device (dk-session `profileAll`) as a dk.profile/1 with `spans`, and a table. */
export async function profSpans({ opts, session, fail }) {
  // --start resets the counters first, so a run starts from zero.
  if (opts.op === 'start') await session.profileState('reset');
  if (opts.op) await session.profileState(opts.op);
  const all = await session.profileAll();
  const modules = await session.modules();
  const hz = all.hz;
  const nameOf = (s) => {
    if (s.kind === 'module') return modules.find((m) => m.index === s.index)?.name ?? `module ${s.index}`;
    if (s.kind === 'phase') return SPAN_PHASES[s.index] ?? `phase ${s.index}`;
    return `poll ${s.index}`;
  };
  const part = spansPart(all, nameOf);
  const spans = part.spans;
  if (spans.length > 0 && !(hz > 0)) fail('the device reported spans without a clock rate', 1);
  const profile = buildProfile({ run: { id: runId('dev', new Date()), target: 'unknown' }, spans: part });
  if (opts.out) writeFileSync(opts.out, `${JSON.stringify(profile)}\n`);
  console.log(`${all.running ? 'running' : 'stopped'}, ${hz} Hz`);
  console.log('name\tcalls\ttotal ms\tmean us\tmax us');
  for (const s of spans) {
    const us = (t) => (t * 1e6) / hz;
    const mean = s.calls > 0 ? us(s.sum_ticks) / s.calls : 0;
    console.log(
      `${s.name}\t${s.calls}\t${(us(s.sum_ticks) / 1000).toFixed(3)}\t${mean.toFixed(1)}\t${us(s.max_ticks).toFixed(1)}`,
    );
  }
  if (opts.out) console.log(`${opts.out}: ${spans.length} spans`);
  return 0;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The load table of the running image: the symbols the ship map names, read from guest memory and decoded by dkprof. */
async function readLoads(prof, client, ship, plan) {
  const reads = prof.loadTable({ maps: [ship] }).reads;
  const snapshot = {};
  for (const { symbol, len } of reads) {
    const found = Object.entries(plan.symbols).filter(([k]) => k.endsWith(`:${symbol}`));
    if (found.length !== 1) throw new Error(`symbol ${symbol}: ${found.length} addresses in the plan`);
    const base = found[0][1];
    let hex = '';
    for (let i = 0; i < len; i += 4) {
      const w = (await client.memPeek(base + i)) ?? 0;
      hex += (w >>> 0).toString(16).padStart(8, '0');
    }
    snapshot[symbol] = hex.slice(0, len * 2);
  }
  return prof.loadTable({ maps: [ship], snapshot });
}

/** The identity of the run: id, target and, with `--image`, the hashes and the load table read from the running emulator. */
async function runInfo({ opts, root, fail }, client) {
  const run = { id: runId('emu', new Date()), target: 'unknown' };
  try {
    run.source_revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  } catch {
    // not a git checkout: leave it out
  }
  if (opts.image) {
    const ship = readJson(opts.image.replace(/\.syx$/, '') + '.addrmap.json');
    const plan = readJson(opts.image.replace(/\.syx$/, '') + '.plan.json');
    run.target = ship.key.device ?? run.target;
    run.firmware_sha256 = ship.key.image_sha256;
    run.runtime_sha256 = ship.key.output_sha256 ?? createHash('sha256').update(readFileSync(opts.image)).digest('hex');
    run.module_sha256 = ship.key.modules ?? [];
    if (ship.key.loader) run.loads = await readLoads(await loadProf(root, fail), client, ship, plan);
  }
  return run;
}

async function connectDaemon({ opts, root, fail }) {
  const { connect, readSocket } = await import('../../packages/control-client/src/index.ts');
  const runDir = path.resolve(root, opts['run-dir'] ?? 'out/native/run');
  const sock = readSocket(runDir);
  if (!sock)
    fail(
      `no emulator socket in ${runDir} (start one: mise run emu:serve; the daemon needs the cf-profile or sharc-profile cargo feature)`,
      1,
    );
  return connect(sock);
}

/** `--cpu sharc`: the DSP counts of `sharc.profile` as a profile. */
async function recordSharc(ctx) {
  const { opts, fail } = ctx;
  const seconds = Number(opts.seconds ?? 0);
  if (!opts.out || (!opts['since-boot'] && !(seconds > 0)))
    fail('profile record --cpu sharc --seconds N --out FILE [--image X.syx] [--run-dir DIR] [--since-boot]');
  const client = await connectDaemon(ctx);
  try {
    if (!opts['since-boot']) {
      await client.call('sharc.profile', { enable: true });
      await sleep(seconds * 1000);
    }
    const a = await client.call('sharc.profile');
    const run = await runInfo(ctx, client);
    const profile = buildProfile({ run, sharc: sharcPart(a) });
    writeFileSync(opts.out, `${JSON.stringify(profile)}\n`);
    console.log(`${opts.out}: ${a.raw.length} counters over ${a.blocks} DSP blocks`);
  } finally {
    client.close();
  }
  return 0;
}

async function record(ctx) {
  const { opts, fail } = ctx;
  const cpu = opts.cpu ?? 'cf';
  if (cpu === 'sharc') return recordSharc(ctx);
  if (cpu !== 'cf' && cpu !== 'peer') fail('--cpu is cf, peer or sharc');
  const core = cpu === 'peer' ? 'peer' : 'main';
  const seconds = Number(opts.seconds);
  if ((!opts['since-boot'] && !(seconds > 0)) || !opts.out)
    fail('profile record --seconds N --out FILE [--image X.syx] [--run-dir DIR] [--since-boot] [--cpu cf|sharc]');
  const client = await connectDaemon(ctx);
  try {
    if (!opts['since-boot']) {
      await client.call('cf.profile', { enable: true, core });
      await sleep(seconds * 1000);
    }
    const after = await client.call('cf.profile', { core });
    const run = await runInfo(ctx, client);
    const part = cfPart(undefined, after);
    if (core === 'peer') {
      // dk.profile/1 has no peer CPU yet: the rows stay `cf` with the series renamed, so a report never names them through MAIN's maps.
      part.clock.source = 'emu.peer.insn';
      for (const r of part.raw) r.series = `peer_${r.series}`;
      for (const k of ['icount', 'frames_taken', 'isr_instructions', 'isr_max'])
        part.metrics.push({ name: `peer.${k}`, value: after[k] ?? 0, unit: k === 'frames_taken' ? 'frames' : 'insn' });
    }
    part.metrics.push({
      name: 'sharc.pc',
      unit: 'insn',
      na_reason: 'not recorded here: wb profile record --cpu sharc records the DSP counts (sharc.profile)',
    });
    const profile = buildProfile({ run, cf: part });
    const raw = profile.raw;
    writeFileSync(opts.out, `${JSON.stringify(profile)}\n`);
    console.log(`${opts.out}: ${raw.length} counters${opts['since-boot'] ? '' : ` over ${seconds} s`}`);
  } finally {
    client.close();
  }
  return 0;
}
