// The cases of tests/rig/shot.toml (the one case table of both voices) on the peer voice, src/voice/peer/shot.c, compiled for the host and played by
// tests/voice-host.c. The SHARC voice runs the same table on the rig (rig.rig.test.ts). The peer voice is mono: the case planes serve as its mono entry (the left plane;
// the peer store folds stereo to (L + R) / 2 itself) and the output is compared with the left reference tables. Not run here: the cursor and instruction checks (SHARC state words and instruction counts),
// the right channel, and a case that pokes the SHARC control words of the pool (`ctl`).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluate, loadRigFile, readF32, type Check, type RigCase, type Trace } from '@digi/sharc-rig-kit';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const module = path.join(import.meta.dirname, '..');
const rigDir = path.join(module, 'tests/rig');
/** The peer voice has no FPU: it computes in fixed point and the float32 reference of the SHARC voice differs in the last bits (and the rate in the last unit of Q16.16); the largest difference is about 1.3e-7. */
const ATOL = 5e-7;
const SHARC_ONLY_CHECKS = new Set(['cursor', 'instructions']);

let directory = '';
let binary = '';

beforeAll(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'shot-voice-'));
  binary = path.join(directory, 'voice-host');
  execFileSync(
    'cc',
    [
      '-std=c11',
      '-fno-strict-aliasing',
      '-Wall',
      '-Wextra',
      '-Werror',
      '-I',
      path.join(module, '../../../../sdk/include'),
      '-I',
      path.join(module, 'src'),
      path.join(module, 'tests/voice-host.c'),
      path.join(module, 'src/voice/peer/shot.c'),
      '-o',
      binary,
    ],
    { timeout: 25_000 },
  );
}, 40_000);

afterAll(() => fs.rmSync(directory, { recursive: true, force: true }));

const isRight = (c: Check) => c.channel === 'right';
const checksOf = (c: RigCase): Check[] => (c.check ?? []).filter((k) => !SHARC_ONLY_CHECKS.has(k.kind) && !isRight(k));
const pokesControl = (c: RigCase) => (c.step ?? []).some((s) => (s.pokes ?? []).some(([target]) => target === 'ctl'));

/** Plays a case on the peer voice; the trace is in the blocks of the case (a trigger block of the DN2 case is silent: the note-on runs in the next block). */
function play(c: RigCase): Trace {
  const lead = (c.device ?? []).includes('dn2') && !(c.device ?? []).includes('dt2');
  const lines: string[] = [];
  for (const p of c.pool ?? []) {
    // the left plane: the first `frames` words of the file
    lines.push(`pcm ${p.index} ${p.frames} ${p.rate} ${p.token ?? 7} ${path.join(rigDir, p.planes)}`);
  }
  const params: Record<string, number> = {};
  const order = ['sample', 'start', 'end', 'play', 'pitch'];
  const shape: { lead: boolean; blocks: number }[] = [];
  let first = true;
  for (const step of c.step ?? [{}]) {
    for (const [, word, value] of step.pokes ?? []) lines.push(`poke ${word} ${value}`);
    Object.assign(params, step.params ?? {});
    lines.push(`params ${order.map((k) => params[k] ?? 0).join(' ')}`);
    if (step.note !== undefined || step.vel !== undefined || first) lines.push(`note ${step.note ?? 60} ${step.vel ?? 100}`);
    first = false;
    const trigger = step.trigger ?? !step.release;
    const blocks = step.blocks ?? 1;
    if (trigger) lines.push('trig');
    const silent = trigger && lead ? 1 : 0;
    lines.push(`render ${blocks - silent}`);
    shape.push({ lead: silent === 1, blocks });
  }
  const text = execFileSync(binary, { input: `${lines.join('\n')}\n`, timeout: 10_000, encoding: 'utf8' });
  const rendered = text
    .trim()
    .split('\n')
    .map((l) => {
      const [, status, ...words] = l.split(' ');
      const bytes = new Uint8Array(new Uint32Array(words.map((w) => parseInt(w, 16))).buffer);
      return { status: Number(status), samples: Array.from(new Float32Array(bytes.buffer)) };
    });
  const trace: Trace = { kind: 'machine', out: [], right: [], cursor: [], input: [], master: [], instructions: [], active: [], failure: null, stepOf: [] };
  let k = 0;
  shape.forEach((s, si) => {
    for (let b = 0; b < s.blocks; b++) {
      if (b === 0 && s.lead) {
        trace.out.push(Array.from({ length: 32 }, () => 0));
        trace.active.push(1);
      } else {
        const r = rendered[k++]!;
        trace.out.push(r.samples);
        trace.active.push(r.status & 1 ? 0 : 1);
      }
      trace.stepOf.push(si);
    }
  });
  expect(k).toBe(rendered.length);
  return trace;
}

describe('the peer voice runs the case table of the SHARC voice', () => {
  const cases = loadRigFile(path.join(rigDir, 'shot.toml')).case.filter((c) => !pokesControl(c) && checksOf(c).length > 0);
  let worst = 0;
  for (const c of cases) {
    it(c.name + (c.device ? ` (${c.device.join(',')})` : ''), () => {
      const trace = play(c);
      for (const check of checksOf(c)) {
        if (check.kind === 'matches-table') {
          const want = readF32(fs.readFileSync(path.join(rigDir, String(check.file))));
          const got = trace.out.slice(check.blocks?.[0] ?? 0, check.blocks?.[1] ?? trace.out.length).flat();
          expect(got.length).toBe(want.length);
          const d = Math.max(...got.map((v, i) => Math.abs(v - want[i]!)));
          worst = Math.max(worst, d);
          expect(d, `${String(check.file)} differs by ${d}`).toBeLessThanOrEqual(Math.max(Number(check.atol), ATOL));
        } else {
          expect(evaluate(trace, check, rigDir), check.kind).toBeNull();
        }
      }
    });
  }
  it('the largest difference to the reference tables stays small', () => {
    console.log(`peer voice: ${cases.length} cases, largest table difference ${worst}`);
    expect(worst).toBeLessThanOrEqual(ATOL);
  });
});
