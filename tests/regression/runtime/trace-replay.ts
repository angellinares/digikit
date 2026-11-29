// SPIKE: replay of a semantic trace (packages/dk-session/src/trace.ts) as a fake daemon under the real DkSession, RuntimeEvents, Ui and test body.
// DIGI_REPLAY=trace.ndjson: `runtimeTests` / `runtimeSuite` then skip the emulator, boot and setup and give the test this runtime instead.
// The fake sits at the daemon seam, two small pieces:
//   transport  answers every host command with the next recorded reply of that command (verifying the request body), and answers LOG pages
//              from the recorded event store: an event is visible once the actions (inputs, non-LOG requests) that preceded its first read happened
//   client     inputs (counted as actions), memory words (the recorded reads), step and status (a virtual emulated clock, always paused)
import fs from 'node:fs';
import {
  DkSession,
  decode8in7,
  frame,
  type DkTransport,
  type Clock,
} from '@digi/dk-session';
import { emulatorClock, type Session } from '@digi/test-support';
import { expect } from 'vitest';
import type { Device } from '@digi/test-support';
import type { TestRuntime } from '../test-runtime.ts';
import { withWaitApi } from '../wait-api.ts';

export interface Rec {
  kind: string;
  a: number;
  ms: number;
  [k: string]: any;
}

const INSNS_PER_MS = 132_000;
const LOG = 0x20;
const PAGE = 6;
const unhex = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));
const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

export class TraceDivergence extends Error {}

export class ReplayWorld {
  elapsed = 0;
  done: number;
  private readonly events: Rec[];
  private readonly reqs = new Map<number, Rec[]>();
  private readonly reads = new Map<number, number[]>();
  private readonly lastRead = new Map<number, number>();
  private ready: Uint8Array[] = [];
  private readonly all = new Map<number, Rec>();
  fallbacks = 0;

  constructor(records: Rec[], test: string) {
    const at = records.findIndex((r) => r.kind === 'mark' && r.test === test);
    if (at < 0) throw new Error(`the trace has no test named '${test}'`);
    const next = records.findIndex((r, i) => i > at && r.kind === 'mark');
    const seg = records.slice(at + 1, next < 0 ? undefined : next);
    for (const r of records.slice(0, at)) if (r.kind === 'req') this.all.set(r.cmd, r);
    this.done = records[at]!.a;
    this.elapsed = seg[0]?.ms ?? 0;
    this.events = records.filter((r) => r.kind === 'event');
    for (const r of seg) {
      if (r.kind === 'req') (this.reqs.get(r.cmd) ?? this.reqs.set(r.cmd, []).get(r.cmd)!).push(r);
      if (r.kind === 'read') (this.reads.get(r.addr) ?? this.reads.set(r.addr, []).get(r.addr)!).push(r.word);
    }
    this.test = test;
  }
  readonly test: string;

  private logReply(from: number): Uint8Array {
    const visible = this.events.filter((e) => e.a <= this.done);
    const oldest = visible[0]?.seq ?? 0;
    const newest = visible.reduce((m, e) => Math.max(m, e.seq), 0);
    const page = from === 0xffffffff ? [] : visible.filter((e) => e.seq >= from).slice(0, PAGE);
    const out = new Uint8Array(9 + 32 * page.length);
    const v = new DataView(out.buffer);
    v.setUint32(0, oldest);
    v.setUint32(4, newest);
    out[8] = page.length;
    page.forEach((e, i) => {
      const at = 9 + 32 * i;
      v.setUint32(at, e.seq);
      v.setUint32(at + 4, e.t);
      v.setUint16(at + 8, e.k);
      v.setUint16(at + 10, e.flags);
      e.args.forEach((x: number, k: number) => v.setUint32(at + 12 + 4 * k, x >>> 0));
    });
    return out;
  }

  transport: DkTransport = {
    send: (msg) => {
      const cmd = msg[5]! & 0x7f;
      const seq = msg[6]!;
      const body = decode8in7(msg.subarray(7, msg.length - 1));
      let status = 0;
      let reply: Uint8Array;
      if (cmd === LOG) {
        const from = new DataView(body.buffer, body.byteOffset, body.byteLength).getUint32(0);
        reply = this.logReply(from);
      } else {
        let rec = this.reqs.get(cmd)?.shift();
        // state a real DkSession caches (INFO, once per session) was asked in an earlier test of the recorded suite: the last reply of that command
        if (!rec && this.all.has(cmd)) {
          rec = this.all.get(cmd);
          this.fallbacks++;
        }
        if (!rec) throw new TraceDivergence(`request 0x${cmd.toString(16)} ${hex(body)}: the trace has no more replies for this command`);
        if (!rec.body.startsWith('len') && rec.body !== hex(body))
          throw new TraceDivergence(`request 0x${cmd.toString(16)}: sent ${hex(body)}, the trace has ${rec.body}`);
        status = rec.status;
        reply = rec.reply.startsWith('len') ? new Uint8Array() : unhex(rec.reply);
        this.done++;
      }
      const payload = new Uint8Array(1 + reply.length);
      payload[0] = status & 0xff;
      payload.set(reply, 1);
      this.ready.push(frame(cmd | 0x40, seq, payload));
    },
    recv: async () => this.ready.shift() ?? null,
  };

  client = {
    inputTap: async () => {
      this.done++;
      return null;
    },
    inputButton: async () => {
      this.done++;
      return null;
    },
    inputTurn: async () => {
      this.done++;
      return null;
    },
    memPeek: async (addr: number) => {
      const q = this.reads.get(addr);
      const w = q && q.length > 0 ? q.shift()! : this.lastRead.get(addr);
      if (w === undefined) return null;
      this.lastRead.set(addr, w);
      return w;
    },
    step: async (instructions: number) => {
      this.elapsed += instructions / INSNS_PER_MS;
      return {};
    },
    status: async () => this.status(),
    call: async (method: string) => {
      throw new TraceDivergence(`the fake daemon has no '${method}'`);
    },
  };

  status() {
    return {
      mode: 'paused',
      elapsed: this.elapsed * INSNS_PER_MS,
      epoch: 0,
      job: null,
      scheduled_inputs: 0,
      audio: null,
      heartbeat: { stalled: false, stall_count: 0, stall_ms: 1000 },
      cf: { input_pending: 0, ready: true, error: null, phase: 'run', pc: 0, icount: this.elapsed * INSNS_PER_MS },
    };
  }
}

export const replayPath = process.env.DIGI_REPLAY;

export function replayRuntime(device: Device): TestRuntime {
  const records = fs
    .readFileSync(replayPath!, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Rec);
  const world = new ReplayWorld(records, expect.getState().currentTestName!);
  const session = {
    options: { device },
    dsp: 'sharc',
    status: async () => world.status(),
    client: world.client,
    expectNoFault: async () => {},
    requireDsp: () => {},
  } as unknown as Session;
  const clock: Clock = emulatorClock(session);
  const dk = new DkSession(world.transport, { clock });
  return withWaitApi({ session, dk, close: async () => {} });
}
