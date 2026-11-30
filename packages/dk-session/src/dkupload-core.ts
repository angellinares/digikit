// The module upload protocol (docs/design/digikit-upload.md) in the browser: a thin wrapper over dkupload.wasm
// (packages/dkupload/src/wasm.rs, the same codec and upload state machine the desktop app runs natively) and an
// async driver over a transport. Written without TS-only runtime syntax so node can import it for the tests.
//
// Two clients live here. `DkClient` wraps the wasm codec (the web page). `DkSession`, at the end of the file, is pure TypeScript:
// the same framing and every command of the protocol (INFO, LIST, upload, DELETE, CLEAR, ABORT, MODULES, CAPACITY, READ, VERIFY, SELECT,
// RESTART, LOG), with the numbers generated from sdk/sdk.toml (`gen_proto.ts`). The desktop app uses it (no wasm, no Python).
import { parseBootReport, type DkBootReport } from './boot-report.ts';
import { wireModuleSettings } from './module-settings.ts';
import { wireModuleQueries } from './module-queries.ts';
import { decodeModulesPage, OLD_MODULES } from './modules-reply.ts';
import {
  CAP as GCAP,
  CAPACITY_KINDS,
  CMD as GCMD,
  LOAD_STATUS,
  LOG_KIND,
  MAX_CHUNK,
  PROTO_VERSION,
  READ_MAX,
  PEEK_MAX,
  SERVICE_CMD,
  STATUS as GSTATUS,
} from './gen_proto.ts';
import { parseLoads, type ModuleState } from './loads.ts';
import type { LoadFailure } from './runtime-log.ts';
import { LogCursor } from './runtime-events.ts';
import { BOOT_WAIT_MS, DEFAULT_HANG_MS, WALL_POLL_MS, poll, stuckGuard, wallClock, type Clock } from './waits.ts';
import { PROBE_EMULATED_MS } from './emu-clock.ts';
import { parseHeapMonitorState } from './heap-monitor.ts';
import { parseViewObserverState, type ViewObserverState } from './view-observer.ts';
import { trace, traceEnabled, traceRequest } from './trace-recorder.ts';
import {
  parameterAddress,
  parseParameterObserver,
  type ParameterKey,
  type ParameterObserverState,
} from './parameter-observer.ts';

export interface DkInfo {
  protocol: number;
  runtime_version: number;
  port: string;
  free_bytes: number;
  max_chunk: number;
  safe_mode: boolean;
  upload_open: boolean;
}
export interface DkEntry {
  path: string;
  size: number;
  /** The file's hash slot, hex (64 characters): the content hash, 4 bytes, then 28 zeros (`fileHashHex`); all zero for a folder. */
  hash: string;
}
export interface DkReply {
  cmd: number;
  seq: number;
  status: number;
  name: string;
  info?: DkInfo;
  list?: { total: number; entries: DkEntry[] };
}
export interface DkProgress {
  done: number;
  total: number;
}
/** Send one whole SysEx message; receive the next one from the device, or null after the timeout. */
export interface DkTransport {
  send(msg: Uint8Array): void | Promise<void>;
  /** `signal`: when it aborts, a transport that can (a native wait) ends the wait early and returns null; the session does not rely on it. */
  recv(timeoutMs: number, signal?: AbortSignal): Promise<Uint8Array | null>;
  /**
   * Data bytes of one stock MidiRpc write request (WriteFileV1) this link takes, when it takes more than `RPC_CHUNK` (rpcfiles.ts): the
   * emulator's USB has no packet limit, and a request costs the stock firmware about 6 ms of model time of its own whatever its size, besides
   * 2.3 us a byte (finding 43, upload speed).
   * A link to a device leaves it out.
   */
  readonly rpcChunk?: number;
  /**
   * DATA requests of the digikit upload this link keeps in flight (`DkSession.put`); 1 when left out. The device takes the next request
   * while it writes the last one (finding 43, "Two requests in flight"). A link to a device leaves it out until that has run on hardware.
   */
  readonly dataDepth?: number;
  /**
   * Make the link usable again after an exchange failed, for example a device that re-enumerated on USB: reopen what the transport holds.
   * Must not throw when the device is not back yet; the next failure calls it again. Does nothing after close().
   */
  recover?(): Promise<void>;
  /** Wait for host commands still completing after a cancelled request. */
  drain?(): Promise<void>;
  /** Let go of the link. */
  close?(): Promise<void>;
}

const cancelledError = () => new DkError({ error: 'cancelled', kind: 'cancelled' });

/** `p`, or a rejection with the cancelled error as soon as `signal` aborts (the abandoned `p` is left to end by itself). */
function abortable<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(cancelledError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(cancelledError());
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/** Rows and words of the DSP stats window (P8d): a header of 4 words, then 16 rows of 6 words. */
const DSP_STATS_ROWS = 16;
const DSP_STATS_WORDS = 4 + 6 * DSP_STATS_ROWS;

/**
 * A used poll slot of the runtime (`dkrt_poll_add`), from PROFILE_STATE: the module record that registered the function (`'runtime'`: the firmware
 * image, a patched-in core module) and the function's address. An empty slot is `undefined`.
 */
export interface PollSlot {
  owner: number | 'runtime';
  fn: number;
}

/** One row of `profileAll`: the span (module record, service phase or poll) and its counters in ticks of the span clock. */
export interface ProfileSpan {
  row: number;
  kind: 'module' | 'phase' | 'poll';
  index: number;
  calls: number;
  sumTicks: bigint;
  maxTicks: number;
}

/** A frozen trace from PROFILE_READ. Start ticks are decimal strings so the trace can be serialized losslessly. */
export interface ProfileTrace {
  version: 1;
  generation: number;
  hz: number;
  dropped: number;
  events: { owner: number; startTicks: string; durationTicks: number }[];
}

/** One row of the DSP stats window (P8d): a DSP dispatch row, 0 to 7 machines and 8 to 15 effects. Cycles are in DSP cycles (the emulator: instructions). */
export interface DspRow {
  row: number;
  kind: 'machine' | 'effect';
  calls: number;
  sumCycles: bigint;
  maxCall: number;
  maxBlock: number;
}

/** The state and the newest complete sweep of the DSP stats window, from PROFILE_DSP. `sweep` is absent until a sweep of the current generation is complete. */
export interface DspStats {
  on: boolean;
  generation: number;
  /** The mirror counters: complete sweeps, sweeps ended by a gap, records ignored. */
  counts: { sweeps: number; gaps: number; ignored: number };
  sweep?: {
    number: number;
    blocks: number;
    maxStockBlockDelta: number;
    overruns: number;
    rows: DspRow[];
  };
}

export class DkError extends Error {
  kind: string;
  /** The spec's status name (`E_FULL`) for a device error. */
  status?: string;
  freeBytes?: number;
  /** The revision a module settings refusal carried. */
  revision?: number;
  constructor(j: { error: string; kind: string; status?: string; free_bytes?: number | null }) {
    super(j.error);
    this.kind = j.kind;
    this.status = j.status;
    this.freeBytes = j.free_bytes ?? undefined;
  }
}

export const CMD = {
  INFO: 0x01,
  LIST: 0x02,
  BEGIN: 0x10,
  DATA: 0x11,
  END: 0x12,
  DELETE: 0x13,
  CLEAR: 0x14,
  ABORT: 0x15,
};
export { MAX_CHUNK };

interface Exports {
  memory: WebAssembly.Memory;
  dk_alloc(n: number): number;
  dk_free(p: number, n: number): void;
  dk_cmd(cmd: number, seq: number, a: number, aLen: number, num: number): number;
  dk_decode(m: number, n: number): number;
  dk_put_new(path: number, pathLen: number, data: number, dataLen: number, chunk: number, seq: number): number;
  dk_put_next(h: number): number;
  dk_put_reply(h: number, m: number, n: number): number;
  dk_put_timeout(h: number): number;
  dk_put_state(h: number): number;
  dk_put_free(h: number): void;
  dk_mock_new(capacity: number): number;
  dk_mock_handle(h: number, m: number, n: number): number;
  dk_mock_ctl(h: number, kind: number, n: number): void;
  dk_mock_files(h: number): number;
  dk_out_ptr(): number;
  dk_out_len(): number;
  dk_err_ptr(): number;
  dk_err_len(): number;
}

export class Dk {
  private x: Exports;
  private constructor(x: Exports) {
    this.x = x;
  }
  static async create(wasm: BufferSource): Promise<Dk> {
    const { instance } = await WebAssembly.instantiate(wasm, {});
    return new Dk(instance.exports as unknown as Exports);
  }

  private bytes(ptr: number, len: number): Uint8Array {
    return new Uint8Array(this.x.memory.buffer.slice(ptr, ptr + len));
  }
  private out(): Uint8Array {
    return this.bytes(this.x.dk_out_ptr(), this.x.dk_out_len());
  }
  private json<T>(): T {
    return JSON.parse(new TextDecoder().decode(this.out())) as T;
  }
  private fail(): never {
    const text = new TextDecoder().decode(this.bytes(this.x.dk_err_ptr(), this.x.dk_err_len()));
    throw new DkError(JSON.parse(text));
  }
  /** Run `f` with the bytes copied into wasm memory. */
  private with<T>(blocks: Uint8Array[], f: (...ptrs: number[]) => T): T {
    const ptrs = blocks.map((b) => {
      const p = this.x.dk_alloc(b.length);
      new Uint8Array(this.x.memory.buffer, p, b.length).set(b);
      return p;
    });
    try {
      return f(...ptrs);
    } finally {
      // Each block has its corresponding pointer from the map above.
      blocks.forEach((b, i) => this.x.dk_free(ptrs[i]!, b.length));
    }
  }

  /** INFO (1), LIST (2, `num` = first index), DELETE (0x13, `path`), CLEAR (0x14) or ABORT (0x15) as a SysEx message. */
  command(cmd: number, seq: number, path = '', num = 0): Uint8Array {
    const a = new TextEncoder().encode(path);
    return this.with([a], (p) => {
      if (this.x.dk_cmd(cmd, seq, p, a.length, num) !== 0) this.fail();
      return this.out();
    });
  }
  /** A reply as JSON. Throws `DkError` for a non-zero status; null when the bytes are not a digikit reply. */
  decode(msg: Uint8Array): DkReply | null {
    return this.with([msg], (p) => {
      if (this.x.dk_decode(p, msg.length) !== 0) return null;
      const j = this.json<DkReply & { error?: string; kind?: string }>();
      if (j.error) throw new DkError(j as unknown as ConstructorParameters<typeof DkError>[0]);
      return j;
    });
  }

  putNew(path: string, data: Uint8Array, seq: number, chunk = MAX_CHUNK): number {
    const p = new TextEncoder().encode(path);
    return this.with([p, data], (a, b) => {
      const h = this.x.dk_put_new(a, p.length, b, data.length, chunk, seq);
      if (h === 0) this.fail();
      return h;
    });
  }
  /** The next message to send, or null. */
  putNext(h: number): Uint8Array | null {
    return this.x.dk_put_next(h) === 1 ? this.out() : null;
  }
  putReply(h: number, msg: Uint8Array): void {
    this.with([msg], (p) => {
      if (this.x.dk_put_reply(h, p, msg.length) !== 0) this.fail();
    });
  }
  putTimeout(h: number): void {
    if (this.x.dk_put_timeout(h) !== 0) this.fail();
  }
  putState(h: number): {
    phase: string;
    done: number;
    total: number;
    seq: number;
    end_retried: boolean;
    hash: string;
  } {
    if (this.x.dk_put_state(h) !== 0) this.fail();
    return this.json();
  }
  putFree(h: number): void {
    this.x.dk_put_free(h);
  }

  mockNew(capacity: number): number {
    return this.x.dk_mock_new(capacity);
  }
  mockHandle(h: number, msg: Uint8Array): Uint8Array | null {
    return this.with([msg], (p) => (this.x.dk_mock_handle(h, p, msg.length) === 1 ? this.out() : null));
  }
  /** kind: 0 drop the next n requests, 1 drop the next n replies, 2 no store, 3 safe mode. */
  mockCtl(h: number, kind: number, n: number): void {
    this.x.dk_mock_ctl(h, kind, n);
  }
  mockFiles(h: number): DkEntry[] {
    this.x.dk_mock_files(h);
    return this.json();
  }
}

/** A transport onto the wasm mock device: a lost message shows as a timeout at once. */
export class MockTransport implements DkTransport {
  dk: Dk;
  handle: number;
  private queue: Uint8Array[] = [];
  constructor(dk: Dk, capacity: number) {
    this.dk = dk;
    this.handle = dk.mockNew(capacity);
  }
  send(msg: Uint8Array): void {
    const r = this.dk.mockHandle(this.handle, msg);
    if (r) this.queue.push(r);
  }
  async recv(): Promise<Uint8Array | null> {
    return this.queue.shift() ?? null;
  }
}

export interface DkOptions {
  timeoutMs?: number;
  retries?: number;
  chunk?: number;
}

/** The wait for the INFO probe that finds out whether a runtime answers at all. */
export const QUICK_TIMEOUT_MS = 1000;

/**
 * A probe: `true` is one try of QUICK_TIMEOUT_MS; a number is one try with that wait in ms (a loaded host answers late). `{ signal, ms }` is one try that
 * the caller ends with `signal` (a harness that measures the wait in emulated time) and that waits `ms` of wall time at most (default: `this.timeoutMs`,
 * a guard for a dead link); an ended probe fails with a `timeout` error like any lost request, so a wait loop treats it as no answer.
 */
export type Quick = boolean | number | { signal: AbortSignal; ms?: number } | { timeoutMs: number; retries?: number };

/**
 * The wait of the first try of an INFO that finds out whether a runtime answers (`{ timeoutMs, retries }` of `Quick`): unlike the other probes, E_BUSY
 * is still retried (a runtime with a busy store answers E_BUSY), and only a lost reply counts as no runtime.
 */
export const INFO_PROBE_TIMEOUT_MS = 2500;

export class DkClient {
  private dk: Dk;
  private t: DkTransport;
  private seq = 0;
  private timeoutMs: number;
  private retries: number;
  private chunk: number;
  /** Requests take turns: the transport has one reply stream, so two overlapping requests would eat each other's reply. */
  private turn: Promise<unknown> = Promise.resolve();
  constructor(dk: Dk, transport: DkTransport, options: DkOptions = {}) {
    this.dk = dk;
    this.t = transport;
    this.timeoutMs = options.timeoutMs ?? 2000;
    this.retries = options.retries ?? 2;
    this.chunk = options.chunk ?? MAX_CHUNK;
  }
  private takeSeq(): number {
    const s = this.seq;
    this.seq = (this.seq + 1) & 0x7f;
    return s;
  }
  /** One request and its reply, after the requests queued before it; retried with a new seq after a timeout. */
  private request(cmd: number, path = '', num = 0, quick = false): Promise<DkReply> {
    const next = this.turn.then(() => this.exchange(cmd, path, num, quick));
    this.turn = next.catch(() => {});
    return next;
  }
  /** `quick`: one short try (a probe for a device that may not run the runtime). Throws DkError. */
  private async exchange(cmd: number, path: string, num: number, quick: boolean): Promise<DkReply> {
    const retries = quick ? 0 : this.retries;
    const timeoutMs = quick ? Math.min(this.timeoutMs, QUICK_TIMEOUT_MS) : this.timeoutMs;
    for (let attempt = 0; attempt <= retries; attempt++) {
      const seq = this.takeSeq();
      await this.t.send(this.dk.command(cmd, seq, path, num));
      const deadline = Date.now() + timeoutMs;
      for (let left = deadline - Date.now(); left > 0; left = deadline - Date.now()) {
        const raw = await this.t.recv(left);
        if (!raw) break;
        let r: DkReply | null;
        try {
          r = this.dk.decode(raw);
        } catch (e) {
          // A device error carries the seq in the JSON only; match it through a second decode of the header.
          if (raw[6] === seq && (raw[5]! & 0x3f) === cmd) throw e;
          continue;
        }
        if (r && r.seq === seq && r.cmd === cmd) return r;
      }
    }
    throw new DkError({ error: 'no reply from the device', kind: 'timeout' });
  }

  /** `quick`: one INFO with a short timeout and no retries. */
  async info(quick = false): Promise<DkInfo> {
    return (await this.request(CMD.INFO, '', 0, quick)).info!;
  }
  async list(): Promise<DkEntry[]> {
    const out: DkEntry[] = [];
    for (;;) {
      const page = (await this.request(CMD.LIST, '', out.length)).list!;
      out.push(...page.entries);
      if (page.entries.length === 0 || out.length >= page.total) return out;
    }
  }
  async delete(path: string): Promise<void> {
    await this.request(CMD.DELETE, path);
  }
  async clear(): Promise<void> {
    await this.request(CMD.CLEAR);
  }
  async abort(): Promise<void> {
    await this.request(CMD.ABORT);
  }

  /** Upload one file. `onProgress` returns false to cancel (the upload is aborted on the device). */
  async put(path: string, data: Uint8Array, onProgress: (p: DkProgress) => boolean | void = () => true): Promise<void> {
    const h = this.dk.putNew(path, data, this.seq, this.chunk);
    let state = this.dk.putState(h);
    try {
      for (;;) {
        for (let m = this.dk.putNext(h); m; m = this.dk.putNext(h)) await this.t.send(m);
        state = this.dk.putState(h);
        if (state.phase === 'done') break;
        const raw = await this.t.recv(this.timeoutMs);
        if (raw) this.dk.putReply(h, raw);
        else this.dk.putTimeout(h);
        state = this.dk.putState(h);
        if (onProgress({ done: state.done, total: state.total }) === false)
          throw new DkError({ error: 'cancelled', kind: 'cancelled' });
      }
      onProgress({ done: state.total, total: state.total });
      this.seq = state.seq;
    } catch (e) {
      this.seq = state.seq;
      // A lost END reply, then E_STATE for the second END: the first one committed. Look the file up.
      if (e instanceof DkError && e.status === 'E_STATE' && state.phase === 'end' && state.end_retried) {
        const found = (await this.list()).some((x) => x.path === path && x.hash === state.hash);
        if (found) return;
      } else if (!(e instanceof DkError && e.kind === 'transport')) {
        await this.abort().catch(() => {});
      }
      throw e;
    } finally {
      this.dk.putFree(h);
    }
  }

  /** CLEAR, then upload `files` again (the device keeps old file data until CLEAR). */
  async repack(
    files: { path: string; data: Uint8Array }[],
    onProgress: (index: number, p: DkProgress) => boolean | void = () => true,
  ): Promise<void> {
    await this.clear();
    for (let i = 0; i < files.length; i++) await this.put(files[i]!.path, files[i]!.data, (p) => onProgress(i, p));
  }
}

/** The store entries that no file of the library (path and `fileHashHex`) matches: a repack would lose them. */
export function repackMissing(listing: DkEntry[], library: { path: string; hash: string }[]): string[] {
  return listing.filter((e) => !library.some((l) => l.path === e.path && l.hash === e.hash)).map((e) => e.path);
}

/** The store path of a module file: `modules/<name>`. */
export function storePath(fileName: string): string {
  return `modules/${fileName.replace(/[^\x20-\x7e]/g, '_').replace(/\//g, '_')}`;
}

/**
 * The store's hash slot of a file (BEGIN, LIST, VERIFY): the +Drive content hash (`dksample::content_hash`, a lookup3 variant over big-endian
 * words, seed 0x43fa243a) `| 1`, 4 bytes big-endian, then 28 zeros. Never 0, so a folder's all-zero slot is not a file's. The same value as
 * `dksample::file_hash` (Rust) and the runtime's `hash32.rs`.
 */
export function fileHash(data: Uint8Array): Uint8Array {
  const rot = (x: number, n: number) => (x << n) | (x >>> (32 - n));
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let a = 0x43fa243a | 0;
  let b = a;
  let c = a;
  const tail = (at: number, n: number) => {
    let w = 0;
    for (let i = 0; i < n; i++) w |= data[at + i]! << (24 - 8 * i);
    return w;
  };
  let at = 0;
  let n = data.length;
  while (n > 12) {
    c = (c + dv.getUint32(at + 8)) | 0;
    const t2 = (dv.getUint32(at + 4) + b + c) | 0;
    const u1 = rot(c, 4) ^ ((dv.getUint32(at) + a - c) | 0);
    const t3 = (t2 + u1) | 0;
    const u2 = ((dv.getUint32(at + 4) + b - u1) | 0) ^ rot(u1, 6);
    const t4 = (t3 + u2) | 0;
    const u3 = ((t2 - u2) | 0) ^ rot(u2, 8);
    const t2b = (t4 + u3) | 0;
    const u4 = ((t3 - u3) | 0) ^ rot(u3, 16);
    a = (t2b + u4) | 0;
    const u5 = ((t4 - u4) | 0) ^ rot(u4, 19);
    b = (a + u5) | 0;
    c = ((t2b - u5) | 0) ^ rot(u5, 4);
    at += 12;
    n -= 12;
  }
  let h = c;
  if (n > 0) {
    if (n <= 4) a = (a + tail(at, n)) | 0;
    else if (n <= 8) {
      a = (a + dv.getUint32(at)) | 0;
      b = (b + tail(at + 4, n - 4)) | 0;
    } else {
      a = (a + dv.getUint32(at)) | 0;
      b = (b + dv.getUint32(at + 4)) | 0;
      c = (c + tail(at + 8, n - 8)) | 0;
    }
    const u1 = ((b ^ c) - rot(b, 14)) | 0;
    const u2 = ((u1 ^ a) - rot(u1, 11)) | 0;
    const u3 = ((u2 ^ b) - rot(u2, 25)) | 0;
    const u4 = ((u3 ^ u1) - rot(u3, 16)) | 0;
    const a2 = ((u4 ^ u2) - rot(u4, 4)) | 0;
    const b2 = ((a2 ^ u3) - rot(a2, 14)) | 0;
    h = ((b2 ^ u4) - rot(b2, 24)) | 0;
  }
  const slot = new Uint8Array(32);
  new DataView(slot.buffer).setUint32(0, (h | 1) >>> 0);
  return slot;
}

/** `fileHash` as hex: the form of `DkEntry.hash` and of what `DkSession.verify` returns. */
export const fileHashHex = (data: Uint8Array): string => hexOf(fileHash(data));

/** What a host says to a runtime without the FILEHASH capability: its store keeps SHA-256, this host sends the content hash. */
export const OLD_STORE = 'Update the firmware: this runtime uses the old store format';

// ---- the pure TypeScript client ------------------------------------------------------------------------------------------------

const PREFIX = [0xf0, 0x7d, 0x64, 0x6b];

/** 8-in-7 packing: each group of up to 7 bytes becomes a collector byte (bit `6 - n` is the top bit of byte `n`) and the 7 bytes with bit 7 cleared. */
export function encode8in7(data: Uint8Array): Uint8Array {
  const out = new Uint8Array(Math.ceil(data.length / 7) * 8 - (data.length % 7 ? 7 - (data.length % 7) : 0));
  let at = 0;
  for (let i = 0; i < data.length; i += 7) {
    const n = Math.min(7, data.length - i);
    let top = 0;
    for (let k = 0; k < n; k++) top |= (data[i + k]! >> 7) << (6 - k);
    out[at++] = top;
    for (let k = 0; k < n; k++) out[at++] = data[i + k]! & 0x7f;
  }
  return out;
}

export function decode8in7(packed: Uint8Array): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < packed.length; i += 8) {
    const top = packed[i]!;
    const n = Math.min(7, packed.length - i - 1);
    for (let k = 0; k < n; k++) out.push(packed[i + 1 + k]! | (((top >> (6 - k)) & 1) << 7));
  }
  return Uint8Array.from(out);
}

/** One request message, F0 to F7. */
export function frame(
  cmd: number,
  seq: number,
  body: Uint8Array = new Uint8Array(),
  version = PROTO_VERSION,
): Uint8Array {
  const packed = encode8in7(body);
  const out = new Uint8Array(8 + packed.length + 0);
  out.set(PREFIX, 0);
  out[4] = version;
  out[5] = cmd & 0x7f;
  out[6] = seq & 0x7f;
  out.set(packed, 7);
  out[7 + packed.length] = 0xf7;
  return out;
}

export interface RawReply {
  cmd: number;
  seq: number;
  /** 0 is ok; the status codes are `gen_proto.ts` STATUS and LOAD_STATUS. */
  status: number;
  /** The body after the status byte. */
  body: Uint8Array;
}

/** One of our replies, or null for any other message. */
export function parseReply(msg: Uint8Array): RawReply | null {
  if (msg.length < 9 || msg[msg.length - 1] !== 0xf7 || !(msg[5]! & 0x40)) return null;
  if (PREFIX.some((b, i) => msg[i] !== b)) return null;
  const body = decode8in7(msg.subarray(7, msg.length - 1));
  if (body.length === 0) return null;
  return {
    cmd: msg[5]! & 0x3f,
    seq: msg[6]!,
    status: body[0]! >= 128 ? body[0]! - 256 : body[0]!,
    body: body.subarray(1),
  };
}

/** The complete `F0 .. F7` messages at the front of `stream` (bytes before an F0 are dropped); the rest stays in `rest`. */
export function splitMessages(stream: Uint8Array): { messages: Uint8Array[]; rest: Uint8Array } {
  const messages: Uint8Array[] = [];
  let at = 0;
  for (;;) {
    const a = stream.indexOf(0xf0, at);
    if (a < 0) return { messages, rest: new Uint8Array() };
    const b = stream.indexOf(0xf7, a);
    if (b < 0) return { messages, rest: stream.slice(a) };
    messages.push(stream.slice(a, b + 1));
    at = b + 1;
  }
}

const STATUS_NAMES = new Map<number, [string, string]>([
  ...LOAD_STATUS.map(([c, n, t]) => [c, [n, t]] as [number, [string, string]]),
  ...GSTATUS.map(([c, n, t]) => [c, [n, t]] as [number, [string, string]]),
]);

/** `E_NOFILE` for -59 (a protocol status wins over a load status with the same number: E_READ is both). */
export function statusName(code: number): string {
  return STATUS_NAMES.get(code)?.[0] ?? `status ${code}`;
}

/** A device status as an error: `what: E_NOFILE (that path is not in the store)`. */
export function deviceError(what: string, status: number, body?: Uint8Array): DkError {
  const [name, text] = STATUS_NAMES.get(status) ?? [`status ${status}`, ''];
  let free: number | undefined;
  if (name === 'E_FULL' && body && body.length >= 4) free = new DataView(body.buffer, body.byteOffset, 4).getUint32(0);
  return new DkError({
    error: `${what}: ${name}${text ? ` (${text})` : ''}`,
    kind: 'device',
    status: name,
    free_bytes: free,
  });
}

export const fmtVersion = (packed: number): string => `${packed >>> 16}.${(packed >>> 8) & 255}.${packed & 255}`;

/**
 * The refusal counters of the card write guard (`core/card-guard`; INFO appends them after the card state): requests to the firmware's eMMC block write
 * and erase that lay outside the rows of their writer class were refused with the driver's out-of-range error. `last_*` describe the last refused request.
 */
export interface DkCardGuard {
  version: number;
  refused_writes: number;
  refused_erases: number;
  /** The first sector and the length in sectors of the last refused request (0 when none was refused). */
  last_sector: number;
  last_sectors: number;
  /** `stock`: a caller in the firmware; `runtime`: the digikit runtime's raw card write. Null when none was refused. */
  last_class: 'stock' | 'runtime' | null;
  last_kind: 'write' | 'erase' | null;
}

/** INFO with the fields of later runtimes (`caps` and the 32-bit runtime version appeared in 0.2). */
export interface DkInfoFull extends DkInfo {
  /** The packed runtime version (major << 16 | minor << 8 | patch). */
  runtime: number;
  caps: number | null;
  card_read_only: boolean;
  /** INFO flags bit 3: the debug module's log sink is present. */
  log_sink: boolean;
  /** INFO flags bit 4: the runtime found a fault record from an earlier run (`crate::fault::seen`). Reading it does not send the FAULT command. */
  fault_found: boolean;
  /** The card's capacity in 512-byte sectors as the firmware's driver reports it (0xFFFFFFFF: the driver is not ready), or null when the runtime does not report it. */
  card_sectors: number | null;
  /** The card check's state: 0 unknown, 1 ours, 2 blank, 3 foreign, 4 unreadable, 5 too small; null when the runtime does not report it. */
  card_state: number | null;
  /** The card write guard's counters (core/card-guard), or null when the runtime does not report them or the module is not in the image (version 0). */
  card_guard: DkCardGuard | null;
  /** The id of the flashed image as 16 hex digits (runtime 0.5.2 and later; patchkit stamps it), or null when the reply has none. */
  image_id: string | null;
  /** The runtime's ABI fingerprint for service files (`CAP_SVC_ABI`; the word a `.dks` carries at header 0x3c), or null when the runtime does not report it. */
  svc_abi: number | null;
  /** The firmware identity of the image as 16 hex digits (`CAP_FW_ID`): the first 8 bytes of the SHA-256 of the stock firmware, the `FW` item of its port file; null when the runtime does not report it. */
  fw_id: string | null;
  /** The boot report when the resident core supplies it. */
  boot?: DkBootReport;
}

/** The LOGCFG state: the default log level, the level of each module record (0xff: the default), and whether the debug module is loaded (it always answers 1). */
export interface LogConfig {
  level: number;
  modules: number[];
  debug: boolean;
}

function parseLogConfig(b: Uint8Array): LogConfig {
  if (b.length < 10) throw new DkError({ error: 'logcfg: malformed reply', kind: 'protocol' });
  return { level: b[0]!, modules: Array.from(b.subarray(1, 9)), debug: b[9] !== 0 };
}

/** The card log of the debug module (LOGCFG op 2 and 3): switch, file of this boot, state, writes of this boot, last write status, time since the last write. */
export type CardLogState = {
  on: boolean;
  file: 'a' | 'b';
  state: 'off' | 'on' | 'full' | 'error';
  writes: number;
  lastStatus: number;
  msSinceWrite: number | null;
};

function parseCardLogState(b: Uint8Array): CardLogState {
  if (b.length < 16) throw new DkError({ error: 'logcfg: malformed reply', kind: 'protocol' });
  return {
    on: b[0] !== 0,
    file: b[1] === 0 ? 'a' : 'b',
    state: (['off', 'on', 'full', 'error'] as const)[b[2]!] ?? 'error',
    writes: u32(b, 4),
    lastStatus: u32(b, 8) | 0,
    msSinceWrite: u32(b, 12) === 0xffffffff ? null : u32(b, 12),
  };
}

/** One card log file (data/digikit/debug/cardlog-a.bin or -b.bin): the header fields and the valid events, oldest first. */
export interface CardLogFile {
  version: number;
  writeNo: number;
  file: 'a' | 'b';
  /** Rolling (the latest events) or incident (the capture around a warn or error), from header byte 17. */
  kind: 'rolling' | 'incident';
  /** The boot counter of the debug module when it wrote the file; the higher number is the newer boot. */
  bootSeq: number;
  oldestSeq: number;
  newestSeq: number;
  /** The device block clock (1500 per second) at the write. */
  blocks: number;
  ringSize: number;
  events: DkLogEvent[];
  /** The file bytes as read (set by `readCardLog`, not by `parseCardLog`). */
  raw?: Uint8Array;
}

export const CARD_LOG_BYTES = 64 + 512 * 32;
const CARD_LOG_MAGIC = 0x444b434c;

/** Decode a card log file (a 64 byte header, then 32 byte event records as in the LOG reply). */
export function parseCardLog(bytes: Uint8Array): CardLogFile {
  if (bytes.length < 64 || u32(bytes, 0) !== CARD_LOG_MAGIC)
    throw new DkError({ error: 'card log: bad header', kind: 'protocol' });
  const headerBytes = u16(bytes, 6);
  const eventBytes = u16(bytes, 8);
  if (headerBytes !== 64 || eventBytes !== 32 || u32(bytes, 32) !== 512 || bytes.length !== CARD_LOG_BYTES)
    throw new DkError({ error: 'card log: bad layout', kind: 'protocol' });
  const n = Math.min(u16(bytes, 10), 512);
  const events: DkLogEvent[] = [];
  for (let i = 0; i < n; i++) {
    const at = headerBytes + eventBytes * i;
    events.push({
      seq: u32(bytes, at),
      time: u32(bytes, at + 4),
      kind: u16(bytes, at + 8),
      flags: u16(bytes, at + 10),
      args: [0, 1, 2, 3, 4].map((k) => u32(bytes, at + 12 + 4 * k)),
    });
  }
  return {
    version: u16(bytes, 4),
    writeNo: u32(bytes, 12),
    file: bytes[16] === 0 ? 'a' : 'b',
    kind: bytes[17] === 0 ? 'rolling' : 'incident',
    bootSeq: u32(bytes, 36),
    oldestSeq: u32(bytes, 20),
    newestSeq: u32(bytes, 24),
    blocks: u32(bytes, 28),
    ringSize: u32(bytes, 32),
    events,
  };
}

export interface DkModule {
  /** Present for a loaded instance that registered public settings. */
  uiInstance?: number;
  index: number;
  name: string;
  version: number;
  /** The runtime version the module needs (header word 0x30 without the trace flag), packed major << 16 | minor << 8 | patch; 0: none. */
  needs: number;
  cf_base: number;
  cf_size: number;
  dsp_off: number;
  dsp_len: number;
  /** What each loaded service holds for the module: the words of its section, by the 8-digit hex of the service name hash (`serviceHash`); a service with nothing has no entry. */
  sections: Record<string, number[]>;
  /** From the `machines` section: the voice rows the module owns (mask). */
  rows: number;
  /** From the `machines` section: the machine types of the module. */
  types: number[];
  /** From the `machines` section: the guard's fault count for those types. */
  faults: number;
  /** From the `machines` section: the guard switched one of them off. */
  guard_off: boolean;
  /** From the `fx` section: a row for each effect row of the module that has a page. */
  effects: DkEffectRow[];
}

/** One effect row of a module: the routes are bit masks (1 master, 2 send). */
export interface DkEffectRow {
  row: number;
  /** The route it runs on in this boot. */
  running: number;
  /** The route the settings give it now: differs from `running` after a pick that waits for its reload. */
  saved: number;
  allowed: number;
  dflt: number;
}

export interface DkLogEvent {
  seq: number;
  time: number;
  kind: number;
  flags: number;
  args: number[];
}

export interface DkSessionOptions {
  timeoutMs?: number;
  retries?: number;
  /** Bytes of a DATA chunk (a multiple of 512, at most 32 KiB). */
  chunk?: number;
  /** DATA requests in flight for `put`, 1 or more; default: the transport's `dataDepth`, else 1. */
  depth?: number;
  /**
   * A harness on the emulator measures a MidiRpc wait in emulated time: `rpc` calls it with its timeout as `emulatedMs`; it runs `run` with a signal that
   * fires after that much emulated time and a wall-time guard `ms` for a dead link. Unset (real hardware), `rpc` waits `timeoutMs` of wall time.
   */
  emulatedProbe?: EmulatedProbe;
  /** Time source of `waitForBoot` and `waitForRestart` (default `wallClock`). A harness and `wb --emu` give `emulatedClock(status)`; a paused daemon gives a stepping clock. */
  clock?: Clock;
  /**
   * Called once per request: true after the matching reply, false after the last failed try (not for a cancelled request), with the reason.
   * `optional`: the command belongs to a module the target may not have loaded (LOG, PEEK, LOGCFG and the other service commands): its loss says
   * nothing about the connection.
   */
  onLink?: (ok: boolean, reason?: string, silentInfo?: boolean, optional?: boolean) => void;
}

/** The commands of service modules: a target answers them only while its module is loaded (CAP_LOG, CAP_PEEK, CAP_LOGCFG, ...). */
const OPTIONAL_COMMANDS: ReadonlySet<number> = new Set(Object.values(SERVICE_CMD));

/** Options of `waitForBoot` and `waitForRestart`. */
export interface BootWaitOptions {
  signal?: AbortSignal;
  /** While true the deadline moves on: the wait gives up only after `timeoutMs` without a reported boot. */
  stillBooting?: () => boolean;
  /** Wait of each probe on a link without `emulatedProbe` (default: the 1 s quick probe); a loaded host sets it high. */
  probeTimeoutMs?: number;
  /** Clock ms between rounds (default: the clock's `pollMs`: 100 emulated, 500 wall). */
  pollMs?: number;
  /** Wall ms the clock may stand still before the wait fails (default DEFAULT_HANG_MS). */
  hangMs?: number;
  /**
   * `waitForBoot` only. 'ready' (default): end at FW_READY of the new boot. 'boot': end at its BOOT_START, for a test of a crash, a fault or the boot itself,
   * where the firmware may never reach its UI loop. `waitForRestart` always waits for 'ready'.
   */
  until?: 'boot' | 'ready';
  /** Require fresh boot events. An INFO reply after a missed probe is insufficient. */
  requireBootEvidence?: boolean;
  /** The INFO boot report read before the restart: the baseline `requireBootEvidence` compares with when the device has no debug log. */
  bootBefore?: DkBootReport;
}

/** See `DkSessionOptions.emulatedProbe`. */
export type EmulatedProbe = <T>(
  run: (limit: { signal: AbortSignal; ms: number }) => Promise<T>,
  emulatedMs: number,
) => Promise<T>;

/** DATA chunks `put` sends under one turn when the depth is above 1; the window drains between turns so that other requests get theirs. */
const WINDOW_CHUNKS = 8;
/** The wait for the replies still in flight once a DATA request has failed. */
const SETTLE_MS = 2000;
/**
 * FW_READY is logged on the first UI-loop pass, right after UI_FIRST (cb139ddec). Runtimes built before that commit log only UI_FIRST and carry the
 * same version (0.8.3), so the fallback is a time window, not a version check. 2 s of clock time is 20 emulated poll rounds.
 */
export const FW_READY_GRACE_MS = 2000;

/**
 * A reply of E_BUSY means the device's store was in use (an SDK file write or commit on its I/O task) and the command did nothing: the same request
 * is sent again after this wait, at most this many times (2 s in all) before the E_BUSY reaches the caller.
 */
export const BUSY_WAIT_MS = 20;
/** The built-in commands that work on the store: only their E_BUSY means "the store is in use, ask again" (a module's own command may answer E_BUSY for its own reasons). */
const STORE_COMMANDS = new Set<number>([
  GCMD.INFO,
  GCMD.LIST,
  GCMD.BEGIN,
  GCMD.DATA,
  GCMD.END,
  GCMD.DELETE,
  GCMD.MKDIR,
  GCMD.CLEAR,
  GCMD.READ,
  GCMD.VERIFY,
  GCMD.ABORT,
]);
export const BUSY_RETRIES = 100;

export const u32 = (b: Uint8Array, at: number) => new DataView(b.buffer, b.byteOffset + at, 4).getUint32(0);
const u16 = (b: Uint8Array, at: number) => new DataView(b.buffer, b.byteOffset + at, 2).getUint16(0);
export const be32 = (n: number) => Uint8Array.of((n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);
const text = new TextEncoder();
const cstr = (b: Uint8Array, at: number): [string, number] => {
  const end = b.indexOf(0, at);
  if (end < 0) throw new DkError({ error: 'malformed reply: string without NUL', kind: 'protocol' });
  return [new TextDecoder().decode(b.subarray(at, end)), end + 1];
};
export const concat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};
const hexOf = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const bytesOfHex = (h: string) => Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));

/** Does the device have the capability `name` (a key of `CAP`)? From the INFO `caps` word; a runtime without one has none of these. */
export function hasCap(info: DkInfoFull, name: keyof typeof GCAP): boolean {
  return info.caps !== null && ((info.caps >>> GCAP[name]) & 1) === 1;
}

/** One CAPACITY entry: `limit` and `used` in the unit of the resource (KiB for STORE, bytes for ARENA and DSP_AREA). */
export type CapacityEntry = { limit: number; used: number; largest: number };

/**
 * The free space of the store, in bytes: the one source for every page. INFO's `free_bytes` is a u32 that the runtime saturates at 4 GiB
 * (a DN2 store is about 19 GiB), so it is only the answer of a runtime without CAPACITY. CAPACITY's STORE entry is in KiB.
 */
export function storeFree(
  info: Pick<DkInfoFull, 'caps' | 'free_bytes'>,
  cap: Record<string, CapacityEntry> | null,
): { free: number; total: number | null } {
  const st = cap?.STORE;
  if (st) return { free: Math.max(0, st.limit - st.used) * 1024, total: st.limit * 1024 };
  return { free: info.free_bytes, total: null };
}

/** `storeFree` for the device behind `s` (reads CAPACITY when the runtime has it). */
export async function storeSpace(
  s: Pick<DkSession, 'info' | 'capacity'>,
  info?: DkInfoFull,
): Promise<{ free: number; total: number | null }> {
  const i = info ?? (await s.info());
  if (hasCap(i, 'CAPACITY')) {
    try {
      return storeFree(i, await s.capacity());
    } catch (e) {
      // The resident core advertises CAPACITY even when the card has no system package to handle it.
      if (!(e instanceof DkError) || e.status !== 'E_PROTO') throw e;
    }
  }
  return storeFree(i, null);
}

// ---- the firmware's own screenshot (stock MidiRpc type 0x04, docs/MIDI-SYSEX-RPC.md) ------------------------------------------------

const RPC_HEADER = [0xf0, 0x00, 0x20, 0x3c, 0x10, 0x00];
const RPC_SCREENSHOT = 0x04;
/** The wait of one readiness probe (`waitRpcService`) and how many to send: up to about 30 s of the boot's intro. */
const RPC_READY_PROBE_MS = 1000;
const RPC_READY_TRIES = 30;
/** Format 1, width 128, height 64, length 1024 (big endian): the 9 bytes before the shadow buffer in a Screenshot reply. */
const SCREEN_HEADER = [0x01, 0x00, 0x80, 0x00, 0x40, 0x00, 0x00, 0x04, 0x00];
export const SCREEN_BYTES = 1024;

/** A stock MidiRpc request: `seq16 00 00 type payload`, 8-in-7 packed after `10 00`. */
export function rpcRequest(type: number, seq: number, payload: Uint8Array = new Uint8Array()): Uint8Array {
  const packed = encode8in7(concat(Uint8Array.of((seq >> 8) & 255, seq & 255, 0, 0, type), payload));
  return concat(Uint8Array.from(RPC_HEADER), packed, Uint8Array.of(0xf7));
}

/** A stock MidiRpc reply as `[type, payload]` (the type without its reply bit), or null for any other message. */
export function parseRpcReply(msg: Uint8Array): [number, Uint8Array] | null {
  if (msg.length < 13 || msg[msg.length - 1] !== 0xf7 || RPC_HEADER.some((b, i) => msg[i] !== b)) return null;
  const body = decode8in7(msg.subarray(6, msg.length - 1));
  if (body.length < 5) return null;
  return [body[4]! & 0x7f, body.subarray(5)];
}

/** The 1024 shadow-buffer bytes of a Screenshot reply payload (`byte (7 - y / 8) + 8 x`, bit `y mod 8`), or null for another shape. */
export function decodeScreen(payload: Uint8Array): Uint8Array | null {
  if (payload.length !== SCREEN_HEADER.length + SCREEN_BYTES || SCREEN_HEADER.some((b, i) => payload[i] !== b))
    return null;
  return payload.subarray(SCREEN_HEADER.length);
}

/** The pixel at (x, y), 0 to 127 and 0 to 63, of a complete `SCREEN_BYTES` screen buffer. */
export const screenPixel = (buf: Uint8Array, x: number, y: number): boolean =>
  ((buf[7 - (y >> 3) + 8 * x]! >> (y & 7)) & 1) === 1;

/** The state of digikit/remote (REMOTE_STATE): enabled (always true while the module is loaded), the state format and how many detents one TURN takes. */
export interface RemoteState {
  enabled: boolean;
  format: number;
  turnLimit: number;
}

/**
 * The whole protocol over a transport (`send` one message, `recv` the next): pure TypeScript, requests one at a time.
 * Required reply fields assume the command's wire format; indexed assertions retain that existing decoder contract.
 */
export class DkSession {
  private t: DkTransport;
  private seq = 0;
  private timeoutMs: number;
  private retries: number;
  private chunk: number;
  private depth: number;
  private emulatedProbe: EmulatedProbe | undefined;
  private sessionClock: Clock;
  private fileHashOk = false;
  /** The `caps` word of the last INFO (undefined before the first one): MODULES decodes by it without asking again. */
  private lastCaps: number | null | undefined;
  private onLink?: DkSessionOptions['onLink'];
  private turn: Promise<unknown> = Promise.resolve();
  /** False from `restart()` until a stock MidiRpc request has been answered in the new boot (`waitRpcService`). */
  private rpcProven = true;
  /** Aborted by `cancelPending`: the requests made before it (waiting for a reply or for their turn) fail with kind `cancelled`. */
  private ctl = new AbortController();
  constructor(transport: DkTransport, options: DkSessionOptions = {}) {
    this.t = transport;
    this.timeoutMs = options.timeoutMs ?? 6000;
    this.retries = options.retries ?? 2;
    this.chunk = options.chunk ?? MAX_CHUNK;
    this.depth = Math.max(1, Math.floor(options.depth ?? transport.dataDepth ?? 1));
    this.emulatedProbe = options.emulatedProbe;
    this.sessionClock = options.clock ?? wallClock;
    this.onLink = options.onLink;
  }

  /** The clock of this session's waits. */
  get clock(): Clock {
    return this.sessionClock;
  }

  /**
   * Run one bounded probe: with an `emulatedProbe`, `run` gets a signal that fires after PROBE_EMULATED_MS of emulated time (a lost request is one missed
   * probe, not the session's `timeoutMs`); without, `run(quick)` (default: the 1 s quick probe).
   */
  probe<T>(run: (quick: Quick) => Promise<T>, quick: Quick = true): Promise<T> {
    return this.emulatedProbe ? this.emulatedProbe((limit) => run(limit), PROBE_EMULATED_MS) : run(quick);
  }

  /** The transport's `rpcChunk`: how much data one MidiRpc write may carry on this link, or undefined (use the default). */
  get rpcChunk(): number | undefined {
    return this.t.rpcChunk;
  }

  private takeSeq(): number {
    const s = this.seq;
    this.seq = (this.seq + 1) & 0x7f;
    return s;
  }

  /**
   * Give up on every request that is waiting for a reply or for its turn (the user pressed Cancel): each fails at once with a `DkError` of
   * kind `cancelled`. Requests made afterwards are not affected. A request that was already sent may still be answered; its reply is ignored.
   */
  cancelPending(): void {
    const old = this.ctl;
    this.ctl = new AbortController();
    old.abort();
  }

  private rawPortHeld = false;

  /** Reserve the link for raw firmware traffic. Queued exchanges finish before the handoff.
   * New session requests are cancelled until the owner releases the link. */
  async reserveTransport(): Promise<() => void> {
    if (this.rawPortHeld) throw cancelledError();
    this.rawPortHeld = true;
    const release = () => {
      this.rawPortHeld = false;
    };
    try {
      await this.turn;
      await this.t.drain?.();
      return release;
    } catch (error) {
      release();
      throw error;
    }
  }

  /** One request and its reply (any status), after the requests queued before it. A timeout sends the request again with a new seq. */
  request(cmd: number, body: Uint8Array = new Uint8Array(), quick: Quick = false): Promise<RawReply> {
    return this.withTurn((signal) => this.exchange(cmd, body, quick, signal));
  }

  /** `fn` alone on the link, after the requests queued before it. */
  private withTurn<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.rawPortHeld) return Promise.reject(cancelledError());
    const signal = this.ctl.signal;
    const next = this.turn.then(() => {
      if (signal.aborted) throw cancelledError();
      return fn(signal);
    });
    this.turn = next.catch(() => {});
    return next;
  }

  /**
   * The DATA requests of `chunks` (consecutive, in order) with up to `depth` in flight, under the caller's turn. `acked` is called once per chunk the
   * device has taken, in order. Replies are matched by seq. The device takes a chunk only at its next offset (or as the exact repeat of the last), so:
   * an ok reply to a later request proves the earlier ones were done (their replies were lost); an error reply stops the sending, the replies still
   * in flight are awaited for `SETTLE_MS`, and the first error is thrown. A timeout stops the sending and sends the unacknowledged chunks again one
   * at a time from the first (`exchange`, with its retries): an E_OFFSET for one that has a later one behind it means it was done.
   */
  private async dataWindow(
    chunks: { off: number; body: Uint8Array }[],
    acked: (i: number) => void,
    signal: AbortSignal,
  ): Promise<void> {
    const flight: number[] = []; // seqs of the requests in flight, oldest first; chunk `done + k` for flight[k]
    let done = 0;
    let sent = 0;
    let failure: { i: number; r: RawReply } | null = null;
    let deadline = 0;
    while (done < chunks.length) {
      while (!failure && sent < chunks.length && sent - done < this.depth) {
        const seq = this.takeSeq();
        await abortable(Promise.resolve(this.t.send(frame(GCMD.DATA, seq, chunks[sent]!.body))), signal);
        flight.push(seq);
        sent++;
        if (flight.length === 1) deadline = Date.now() + this.timeoutMs;
      }
      if (flight.length === 0) break; // an error and nothing more in flight
      const left = (failure ? Math.min(deadline, Date.now() + SETTLE_MS) : deadline) - Date.now();
      const raw = left > 0 ? await abortable(this.t.recv(left, signal), signal) : null;
      if (!raw) {
        if (failure) break;
        // a timeout: what is in flight is sent again, one request at a time
        for (let i = done; i < sent; i++) {
          const c = chunks[i]!;
          const r = await this.exchange(GCMD.DATA, c.body, false, signal);
          if (r.status !== 0 && !(statusName(r.status) === 'E_OFFSET' && i < sent - 1))
            throw deviceError(`data at ${c.off}`, r.status, r.body);
          acked(i);
        }
        flight.length = 0;
        done = sent;
        continue;
      }
      const r = parseReply(raw);
      const k = r && r.cmd === GCMD.DATA ? flight.indexOf(r.seq) : -1;
      if (!r || k < 0) continue; // a stale reply (an earlier retry) or something else
      if (r.status !== 0) failure ??= { i: done + k, r };
      else if (!failure) for (let n = 0; n <= k; n++) acked(done + n);
      flight.splice(0, k + 1);
      done += k + 1;
      deadline = Date.now() + this.timeoutMs;
    }
    if (failure && statusName(failure.r.status) === 'E_BUSY') {
      // the store was in use: nothing of the chunk was taken and the chunks behind it were refused at their offset; send them again in turn
      for (let i = failure.i; i < chunks.length; i++) {
        const r = await this.exchange(GCMD.DATA, chunks[i]!.body, false, signal);
        if (r.status !== 0) throw deviceError(`data at ${chunks[i]!.off}`, r.status, r.body);
        acked(i);
      }
      return;
    }
    if (failure) throw deviceError(`data at ${chunks[failure.i]!.off}`, failure.r.status, failure.r.body);
  }

  private async exchange(cmd: number, body: Uint8Array, quick: Quick, signal: AbortSignal): Promise<RawReply> {
    const probe = typeof quick === 'object' && 'signal' in quick ? quick : null;
    const timed = typeof quick === 'object' && 'timeoutMs' in quick ? quick : null;
    const retries = timed ? (timed.retries ?? 0) : quick ? 0 : this.retries;
    const timeoutMs = probe
      ? (probe.ms ?? this.timeoutMs)
      : timed
        ? timed.timeoutMs
        : typeof quick === 'number'
          ? quick
          : quick
            ? Math.min(this.timeoutMs, QUICK_TIMEOUT_MS)
            : this.timeoutMs;
    const retryBusy = (!quick || timed !== null) && STORE_COMMANDS.has(cmd);
    // the caller's signal ends the probe (a timeout), the session's signal cancels it
    const lost = () => new DkError({ error: 'no reply from the device', kind: 'timeout' });
    let both = signal;
    let release = () => {};
    if (probe) {
      const c = new AbortController();
      const stop = () => c.abort();
      if (signal.aborted || probe.signal.aborted) c.abort();
      signal.addEventListener('abort', stop, { once: true });
      probe.signal.addEventListener('abort', stop, { once: true });
      release = () => {
        signal.removeEventListener('abort', stop);
        probe.signal.removeEventListener('abort', stop);
      };
      both = c.signal;
    }
    try {
      const r = await this.exchangeLoop(cmd, body, retries, retryBusy, timeoutMs, both);
      if (traceEnabled) await traceRequest(cmd, body, r);
      this.onLink?.(true);
      return r;
    } catch (e) {
      const failure =
        probe && probe.signal.aborted && !signal.aborted && e instanceof DkError && e.kind === 'cancelled' ? lost() : e;
      if (failure !== e) {
        // the probe saw the device gone: reopen the link before the next request
        try {
          await this.t.recover?.();
        } catch {
          // the device may not be back yet; the next failure calls recover again
        }
      }
      if (!(failure instanceof DkError && failure.kind === 'cancelled'))
        this.onLink?.(
          false,
          failure instanceof Error ? failure.message : String(failure),
          cmd === GCMD.INFO && failure instanceof DkError && failure.kind === 'timeout',
          OPTIONAL_COMMANDS.has(cmd),
        );
      throw failure;
    } finally {
      release();
    }
  }

  private async exchangeLoop(
    cmd: number,
    body: Uint8Array,
    retries: number,
    retryBusy: boolean,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<RawReply> {
    let busy = 0;
    let linkError: unknown;
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (signal.aborted) throw cancelledError();
      const seq = this.takeSeq();
      linkError = undefined;
      let answered = false;
      try {
        await abortable(Promise.resolve(this.t.send(frame(cmd, seq, body))), signal);
      } catch (e) {
        if (e instanceof DkError && e.kind === 'cancelled') throw e;
        // a transport without `recover` cannot reopen its link: a retry would not help, so rethrow as before
        if (typeof this.t.recover !== 'function') throw e;
        linkError = e;
      }
      if (linkError === undefined) {
        const deadline = Date.now() + timeoutMs;
        for (let left = deadline - Date.now(); left > 0; left = deadline - Date.now()) {
          let raw: Uint8Array | null;
          try {
            raw = await abortable(this.t.recv(left, signal), signal);
          } catch (e) {
            if (e instanceof DkError && e.kind === 'cancelled') throw e;
            // a transport without `recover` cannot reopen its link: rethrow at once
            if (typeof this.t.recover !== 'function') throw e;
            linkError = e;
            break;
          }
          if (!raw) break;
          const r = parseReply(raw);
          if (r && r.seq === seq && r.cmd === cmd) {
            if (!retryBusy || statusName(r.status) !== 'E_BUSY' || busy >= BUSY_RETRIES) return r;
            // the device's store is in use: the request did nothing; ask again shortly (not a timeout: it does not use up a retry)
            busy++;
            await abortable(new Promise<void>((done) => setTimeout(done, BUSY_WAIT_MS)), signal);
            attempt--;
            answered = true;
            break;
          }
        }
      }
      // No reply, or the transport failed: the link may be stale (a device that re-enumerated); the transport reopens it before the next try
      // and before the next request.
      if (!answered && !signal.aborted) {
        try {
          await this.t.recover?.();
        } catch {
          // the device may not be back yet; the next failure calls recover again
        }
      }
    }
    throw linkError !== undefined ? linkError : new DkError({ error: 'no reply from the device', kind: 'timeout' });
  }

  private async ok(
    cmd: number,
    what: string,
    body: Uint8Array = new Uint8Array(),
    quick: Quick = false,
  ): Promise<Uint8Array> {
    const r = await this.request(cmd, body, quick);
    if (r.status !== 0) throw deviceError(what, r.status, r.body);
    return r.body;
  }

  /** Fail at once, with `OLD_STORE`, for a runtime whose store keeps SHA-256 (asked once, before the first command that carries a file hash). */
  private async needFileHash(): Promise<void> {
    if (this.fileHashOk) return;
    if (!hasCap(await this.info(), 'FILEHASH')) throw new DkError({ error: OLD_STORE, kind: 'request' });
  }

  /** `quick`: one INFO with a short timeout and no retries (a probe for a device that may not run the runtime). */
  async info(quick: Quick = false): Promise<DkInfoFull> {
    const b = await this.ok(GCMD.INFO, 'info', undefined, quick);
    const protocol = u16(b, 0);
    let runtime = u16(b, 2);
    const [port, nulEnd] = cstr(b, 4);
    // the runtime writes the id in a 4-byte field: a name of fewer than 3 characters is followed by more NULs
    const at = nulEnd + Math.max(0, 3 - port.length);
    const free = u32(b, at);
    const maxChunk = u32(b, at + 4);
    const flags = b[at + 8]!;
    // appended by later runtimes: the log range (8 bytes), then the packed runtime version and the capability bits
    let caps: number | null = null;
    let imageId: string | null = null;
    let svcAbi: number | null = null;
    let fwId: string | null = null;
    let cardSectors: number | null = null;
    let cardState: number | null = null;
    let cardGuard: DkCardGuard | null = null;
    let boot: DkBootReport | undefined;
    if (b.length >= at + 9 + 8 + 8) {
      runtime = u32(b, at + 9 + 8);
      caps = u32(b, at + 9 + 12);
      // then the id of the flashed image (8 bytes, runtime 0.5.2)
      if (b.length >= at + 9 + 16 + 8) {
        imageId = Array.from(b.subarray(at + 9 + 16, at + 9 + 24), (x) => x.toString(16).padStart(2, '0')).join('');
      }
      // then the ABI fingerprint of service files (4 bytes), when the capability SVC_ABI is set
      if (caps !== null && ((caps >>> GCAP.SVC_ABI) & 1) === 1 && b.length >= at + 9 + 24 + 4)
        svcAbi = u32(b, at + 9 + 24);
      // then the firmware identity (8 bytes), when the capability FW_ID is set
      let o = at + 9 + 28;
      if (svcAbi !== null && caps !== null && ((caps >>> GCAP.FW_ID) & 1) === 1 && b.length >= o + 8) {
        fwId = Array.from(b.subarray(o, o + 8), (x) => x.toString(16).padStart(2, '0')).join('');
        o += 8;
      }
      // then the card's capacity in sectors and the card check's state (4 bytes each)
      if (b.length >= o + 8) {
        cardSectors = u32(b, o);
        cardState = u32(b, o + 4);
        o += 8;
        // then the card write guard's six words: version (0: not in the image), refused writes, refused erases, the last refused sector and length, class | kind << 8
        if (b.length >= o + 24 && u32(b, o) !== 0) {
          const refused = u32(b, o + 4) + u32(b, o + 8) > 0;
          const classKind = u32(b, o + 20);
          cardGuard = {
            version: u32(b, o),
            refused_writes: u32(b, o + 4),
            refused_erases: u32(b, o + 8),
            last_sector: u32(b, o + 12),
            last_sectors: u32(b, o + 16),
            last_class: refused ? ((classKind & 255) === 1 ? 'runtime' : 'stock') : null,
            last_kind: refused ? (((classKind >>> 8) & 255) === 1 ? 'erase' : 'write') : null,
          };
        }
        boot = parseBootReport(b.subarray(o + 24));
      }
    }
    const info: DkInfoFull = {
      protocol,
      runtime_version: u16(b, 2),
      runtime,
      caps,
      image_id: imageId,
      svc_abi: svcAbi,
      fw_id: fwId,
      card_sectors: cardSectors,
      card_state: cardState,
      card_guard: cardGuard,
      ...(boot ? { boot } : {}),
      port,
      free_bytes: free,
      max_chunk: maxChunk,
      safe_mode: (flags & 1) !== 0,
      upload_open: (flags & 2) !== 0,
      card_read_only: (flags & 4) !== 0,
      log_sink: (flags & 8) !== 0,
      fault_found: (flags & 16) !== 0,
    };
    this.fileHashOk = hasCap(info, 'FILEHASH');
    this.lastCaps = caps;
    return info;
  }

  /**
   * The store's entries, or (`prefix`, runtime 0.3.0, capability FOLDERS) those whose path starts with it. A folder with nothing in it is an
   * entry of size 0 and a zero hash.
   */
  async list(prefix?: string): Promise<DkEntry[]> {
    await this.needFileHash();
    const out: DkEntry[] = [];
    const tail = prefix ? concat(text.encode(prefix), Uint8Array.of(0)) : new Uint8Array();
    for (;;) {
      const b = await this.ok(GCMD.LIST, 'ls', concat(be32(out.length), tail));
      const total = u32(b, 0);
      const n = b[4]!;
      let at = 5;
      for (let i = 0; i < n; i++) {
        const [path, next] = cstr(b, at);
        out.push({ path, size: u32(b, next), hash: hexOf(b.subarray(next + 4, next + 36)) });
        at = next + 36;
      }
      if (n === 0 || out.length >= total) return out;
    }
  }

  /** MKDIR (runtime 0.3.0): make a folder. Ok when it exists; E_PATH when the path is a file or inside one. */
  async mkdir(path: string): Promise<void> {
    await this.ok(GCMD.MKDIR, 'mkdir', concat(text.encode(path), Uint8Array.of(0)));
  }

  /** RENAME (runtime 0.5.7, capability RENAME): rename or move a file or an empty folder. The data and its hash stay, and the folder it
   * leaves stays. E_NOFILE: no such entry; E_PATH: `to` is taken, inside a file or inside `from`, or a path breaks the rules. */
  async rename(from: string, to: string): Promise<void> {
    await this.ok(
      GCMD.RENAME,
      'rename',
      concat(text.encode(from), Uint8Array.of(0), text.encode(to), Uint8Array.of(0)),
    );
  }

  async delete(path: string): Promise<void> {
    await this.ok(GCMD.DELETE, 'rm', concat(text.encode(path), Uint8Array.of(0)));
  }
  async clear(): Promise<void> {
    await this.ok(GCMD.CLEAR, 'clear', be32(0x434c5221));
  }
  async abort(): Promise<void> {
    await this.ok(GCMD.ABORT, 'abort');
  }

  /** The loaded modules with their ranges, needed runtime versions and faults (MODULES, runtime 0.2.0, capability MODULES), every page. */
  async modules(quick: Quick = false): Promise<DkModule[]> {
    const caps = this.lastCaps !== undefined ? this.lastCaps : (await this.info(quick)).caps;
    if (caps === null || ((caps >>> GCAP.MODULE_SECTIONS) & 1) === 0)
      throw new DkError({ error: OLD_MODULES, kind: 'request' });
    const out: DkModule[] = [];
    let start = 0;
    for (;;) {
      const b = await this.ok(GCMD.MODULES, 'modules', Uint8Array.of(start), quick);
      const { total, modules } = decodeModulesPage(b, caps);
      for (const m of modules) {
        out.push(m);
        start = m.index + 1;
      }
      const n = modules.length;
      if (out.length >= total || n === 0) return out;
    }
  }

  moduleSettings(slot: number, instance: number, current: () => boolean) {
    return wireModuleSettings(this, slot, instance, current);
  }

  moduleQueries(slot: number, instance: number, current: () => boolean) {
    return wireModuleQueries(this, slot, instance, current);
  }

  /** CAPACITY (runtime 0.2.2): per resource `{limit, used, largest}`, keyed by the kind's name. */
  async capacity(): Promise<Record<string, CapacityEntry>> {
    const b = await this.ok(GCMD.CAPACITY, 'capacity');
    const names = new Map(Object.entries(CAPACITY_KINDS).map(([n, k]) => [k as number, n]));
    const out: Record<string, CapacityEntry> = {};
    for (let i = 0; i < b[1]!; i++) {
      const at = 2 + 13 * i;
      out[names.get(b[at]!) ?? `kind${b[at]}`] = {
        limit: u32(b, at + 1),
        used: u32(b, at + 5),
        largest: u32(b, at + 9),
      };
    }
    return out;
  }

  /**
   * LOADS (runtime 0.5.11; version 2 with the module states): every module of the last boot's selection with its state, load code and, for a refusal, the
   * plan's detail words, from the runtime's own record (no debug module needed). `parseLoads` reads version 1 and 2.
   */
  async loadStates(): Promise<ModuleState[]> {
    return parseLoads(await this.ok(GCMD.LOADS, 'loads'));
  }

  /**
   * The modules of the last boot's selection that did not load (a negative load code), from `loadStates`. `name` is the file name (`usb-fast.dkm`), `result` the
   * negative load code, `needs` (E_IMPORT only) the module its imports need that is not in the image (`usb-bulk`).
   */
  async loadFailures(): Promise<LoadFailure[]> {
    return (await this.loadStates())
      .filter((m) => m.result < 0)
      .map((m) => ({ name: m.name, result: m.result, ...(m.needs ? { needs: m.needs } : {}) }));
  }

  /** READ (runtime 0.2.4): the file size and up to 768 bytes of a store file from `offset` (fewer at the end of the file). */
  async read(path: string, offset: number, length: number): Promise<{ size: number; bytes: Uint8Array }> {
    const b = await this.ok(GCMD.READ, 'read', concat(text.encode(path), Uint8Array.of(0), be32(offset), be32(length)));
    if (b.length < 4) throw new DkError({ error: 'read: malformed reply', kind: 'protocol' });
    return { size: u32(b, 0), bytes: b.subarray(4) };
  }
  /** The first 0xa0 bytes of a store file (a .dkm header). */
  async header(path: string): Promise<Uint8Array> {
    return (await this.read(path, 0, HEADER_BYTES)).bytes;
  }
  /**
   * VERIFY (runtime 0.2.4): the hash slot (hex, `fileHashHex`) of a store file, computed by the device from a fresh read of the card. With `offset`
   * (a multiple of 512) and `length` (runtime 0.3.0): of that range, so a large file is checked in pieces.
   */
  async verify(path: string, offset?: number, length?: number): Promise<string> {
    await this.needFileHash();
    let body = concat(text.encode(path), Uint8Array.of(0));
    if (offset !== undefined) body = concat(body, be32(offset), be32(length ?? 0));
    const b = await this.ok(GCMD.VERIFY, 'verify', body);
    if (b.length !== 32) throw new DkError({ error: 'verify: malformed reply', kind: 'protocol' });
    return hexOf(b);
  }
  /** Is the file on the card the bytes of `data`? One ranged VERIFY per `piece` bytes, compared with the hash of the same range. */
  async verifyFile(
    path: string,
    data: Uint8Array,
    piece = 1 << 20,
    onProgress: (done: number, total: number) => void = () => {},
  ): Promise<boolean> {
    if (data.length === 0) return (await this.verify(path)) === fileHashHex(data);
    for (let off = 0; off < data.length; off += piece) {
      const part = data.subarray(off, Math.min(data.length, off + piece));
      if ((await this.verify(path, off, part.length)) !== fileHashHex(part)) return false;
      onProgress(off + part.length, data.length);
    }
    return true;
  }
  /** SELECT (runtime 0.0.4): replace the selection record (what the next boot loads). */
  async select(paths: string[]): Promise<void> {
    if (paths.length > 8) throw new DkError({ error: 'a selection holds at most 8 paths', kind: 'request' });
    await this.ok(
      GCMD.SELECT,
      'select',
      concat(Uint8Array.of(paths.length), ...paths.map((p) => concat(text.encode(p), Uint8Array.of(0)))),
    );
  }
  /** RESTART: the reply comes first, then the device resets. See `waitForBoot`. */
  async restart(): Promise<void> {
    await this.ok(GCMD.RESTART, 'restart');
    this.rpcProven = false;
  }
  /**
   * RETRY (resident core, also in a core-only boot): clear the boot counter without an upload, so that the next boot tries the system package again. It restarts nothing; call
   * `restart` after it. No body; E_STATE while an upload is open or the store is busy.
   */
  async retry(): Promise<void> {
    await this.ok(GCMD.RETRY, 'retry');
  }
  /**
   * RELOAD (runtime capability RELOAD): queue the reload of the loaded module (or, with `services/<name>.dks`, the service and its consumers) that came from the store path `path`; the new file is on the card already. The reply says only that the
   * job is queued (E_BUSY: one runs, E_STATE: an upload is open, E_NOT_FOUND: no loaded module or service has that path). See `reloadState` and `reloadAndWait`.
   */
  async reload(path: string): Promise<void> {
    await this.ok(GCMD.RELOAD, 'reload', concat(text.encode(path), Uint8Array.of(0)));
  }
  /**
   * LOAD (runtime capability LIVE): queue the load of the module file at the store path `path`, which no loaded module came from; the file is on the card already. The same job and
   * replies as `reload`, except E_LOADED (a module of that path is loaded) in place of E_NOT_FOUND. See `loadAndWait`.
   */
  async load(path: string): Promise<void> {
    await this.ok(GCMD.LOAD, 'load', concat(text.encode(path), Uint8Array.of(0)));
  }
  /**
   * UNLOAD (runtime capability LIVE): queue the unload of the loaded module that came from the store path `path` (no replacement; the file stays on the card). The same job and
   * replies as `reload`. See `unloadAndWait`.
   */
  async unload(path: string): Promise<void> {
    await this.ok(GCMD.UNLOAD, 'unload', concat(text.encode(path), Uint8Array.of(0)));
  }
  /**
   * RELOAD_STATE: the state of the live job, whichever it is (a load, an unload or a reload). `phase` 0 (no job yet), 1 (queued or running) or 2 (finished), the `result` (0 is ok;
   * else the refusal before anything changed, or the failure after the old module was torn down), the job's `step`, `op` (1 load, 2 unload, 3 reload; 0 from a runtime that does not say) and `unloaded`: true when the module was torn down, so it is not
   * loaded unless the result is 0 and the job loaded; false when it still runs (or, for a load, was never there).
   */
  async reloadState(): Promise<{ phase: number; result: number; step: number; unloaded: boolean; op: number }> {
    const b = await this.ok(GCMD.RELOAD_STATE, 'reload state');
    return {
      phase: b[0]!,
      result: new DataView(b.buffer, b.byteOffset, b.byteLength).getInt32(1),
      step: b[5]!,
      unloaded: b[6] === 1,
      op: b[7] ?? 0,
    };
  }
  /** Queue with `queue`, then `reloadState` on the session clock until the job ends: `{ result, unloaded }` (see `reloadState`). A job that does not end within `withinMs` rejects. */
  private async liveAndWait(
    queue: () => Promise<void>,
    what: string,
    opts: { withinMs?: number; pollMs?: number; hangMs?: number },
  ): Promise<{ result: number; unloaded: boolean }> {
    await queue();
    const s = await poll(
      this.sessionClock,
      () => this.reloadState(),
      (v) => v.phase === 2,
      {
        withinMs: opts.withinMs ?? 30_000,
        intervalMs: opts.pollMs ?? this.sessionClock.pollMs ?? WALL_POLL_MS,
        message: what,
        hangMs: opts.hangMs,
      },
    );
    return { result: s.result, unloaded: s.unloaded };
  }
  /** `reload`, then wait for the job: `{ result, unloaded }` (see `reloadState`). */
  async reloadAndWait(
    path: string,
    opts: { withinMs?: number; pollMs?: number; hangMs?: number } = {},
  ): Promise<{ result: number; unloaded: boolean }> {
    return this.liveAndWait(() => this.reload(path), `the reload of ${path}`, opts);
  }
  /** `load`, then wait for the job: `{ result, unloaded }`; a result of 0 means the module is loaded. */
  async loadAndWait(
    path: string,
    opts: { withinMs?: number; pollMs?: number; hangMs?: number } = {},
  ): Promise<{ result: number; unloaded: boolean }> {
    return this.liveAndWait(() => this.load(path), `the load of ${path}`, opts);
  }
  /** `unload`, then wait for the job: `{ result, unloaded }`; a result of 0 (with `unloaded`) means the module is not loaded any more. */
  async unloadAndWait(
    path: string,
    opts: { withinMs?: number; pollMs?: number; hangMs?: number } = {},
  ): Promise<{ result: number; unloaded: boolean }> {
    return this.liveAndWait(() => this.unload(path), `the unload of ${path}`, opts);
  }
  /** LOG (the debug module `digikit/debug`): events from `from` on (the log of this boot), `[oldest, newest, events]`. */
  async logPage(from: number, quick: Quick = false): Promise<[number, number, DkLogEvent[]]> {
    const b = await this.ok(SERVICE_CMD.LOG, 'log', be32(from), quick);
    const n = b[8]!;
    const events: DkLogEvent[] = [];
    for (let i = 0; i < n; i++) {
      const at = 9 + 32 * i;
      events.push({
        seq: u32(b, at),
        time: u32(b, at + 4),
        kind: u16(b, at + 8),
        flags: u16(b, at + 10),
        args: [0, 1, 2, 3, 4].map((k) => u32(b, at + 12 + 4 * k)),
      });
    }
    return [u32(b, 0), u32(b, 4), events];
  }
  /**
   * PEEK (the debug module `digikit/debug`): `length` bytes of RAM from `addr`, inside the ranges of the device file (`[digikit] peek`); longer
   * reads are made of requests of PEEK_MAX bytes. The same call serves the emulator and a device: only the transport differs.
   */
  async peek(addr: number, length: number, quick: Quick = false): Promise<Uint8Array> {
    const out = new Uint8Array(length);
    for (let at = 0; at < length; at += PEEK_MAX) {
      const n = Math.min(PEEK_MAX, length - at);
      const body = new Uint8Array(6);
      new DataView(body.buffer).setUint32(0, addr + at);
      new DataView(body.buffer).setUint16(4, n);
      const b = await this.ok(SERVICE_CMD.PEEK, 'peek', body, quick);
      if (b.length < 6 + n || u32(b, 0) !== addr + at || u16(b, 4) !== n)
        throw new DkError({ error: 'peek: malformed reply', kind: 'protocol' });
      out.set(b.subarray(6, 6 + n), at);
    }
    return out;
  }
  /**
   * SETUP (debug module): queue the change of a track's machine or filter type. The UI task performs it through the firmware's own kit commit and logs
   * SETUP_DONE with the returned `seq` (wait for it: `trackSetup`). Refused with E_BUSY while one request is queued. Returns the request's seq.
   */
  async setup(what: 'machine' | 'filter', track: number, type: number, quick: Quick = false): Promise<number> {
    const op = { machine: 1, filter: 2 }[what];
    const b = await this.ok(SERVICE_CMD.SETUP, 'setup', Uint8Array.of(op, track, type), quick);
    if (b.length < 1) throw new DkError({ error: 'setup: malformed reply', kind: 'protocol' });
    return b[0]!;
  }
  /** PROFILE_STATE (debug module): get the state, start spans (with a trace for `startTrace`), stop, or reset. The reply includes the span clock ticks elapsed while running since reset. */
  async profileState(
    op: 'get' | 'start' | 'stop' | 'reset' | 'startTrace',
    quick: Quick = false,
  ): Promise<{
    running: boolean;
    hz: number;
    rows: number;
    elapsedTicks: bigint;
    polls: (PollSlot | undefined)[];
    traceVersion?: number;
    traceGeneration?: number;
  }> {
    const code = { get: 0, start: 1, stop: 2, reset: 3, startTrace: 4 }[op];
    const b = await this.ok(SERVICE_CMD.PROFILE_STATE, 'profile state', Uint8Array.of(code), quick);
    if (b.length < 15) throw new DkError({ error: 'profile state: malformed reply', kind: 'protocol' });
    const elapsedTicks = new DataView(b.buffer, b.byteOffset, b.length).getBigUint64(7);
    // the 4 poll slots follow (u8 owner: 0 empty, 1 + record, 0xff firmware image; u32 address); a debug module from before them sends none
    const polls: (PollSlot | undefined)[] = [];
    for (let at = 15; at + 5 <= Math.min(35, b.length); at += 5)
      polls.push(b[at] === 0 ? undefined : { owner: b[at] === 0xff ? 'runtime' : b[at]! - 1, fn: u32(b, at + 1) });
    const state = { running: b[0] === 1, hz: u32(b, 1), rows: u16(b, 5), elapsedTicks, polls };
    const traceVersion = b[35];
    if (op === 'startTrace') {
      const traceGeneration = b.length >= 40 ? u32(b, 36) : 0;
      if (traceVersion !== 1 || !traceGeneration)
        throw new DkError({ error: 'profile state: missing trace generation', kind: 'protocol' });
      return { ...state, traceVersion, traceGeneration };
    }
    return traceVersion === undefined ? state : { ...state, traceVersion };
  }
  /** PROFILE_READ (debug module): the span rows from row `first`; the device may return fewer rows than a page holds. */
  async profileRead(
    first = 0,
    quick: Quick = false,
  ): Promise<{ first: number; rows: { calls: number; sumTicks: bigint; maxTicks: number }[] }> {
    const body = new Uint8Array(2);
    new DataView(body.buffer).setUint16(0, first);
    const b = await this.ok(SERVICE_CMD.PROFILE_READ, 'profile read', body, quick);
    if (b.length < 3 || b.length < 3 + 16 * b[2]!)
      throw new DkError({ error: 'profile read: malformed reply', kind: 'protocol' });
    const view = new DataView(b.buffer, b.byteOffset, b.length);
    const rows = [];
    for (let i = 0; i < b[2]!; i++) {
      const at = 3 + 16 * i;
      rows.push({ calls: view.getUint32(at), sumTicks: view.getBigUint64(at + 4), maxTicks: view.getUint32(at + 12) });
    }
    return { first: u16(b, 0), rows };
  }
  /** PROFILE_READ in trace mode: page through the frozen trace, pinning the generation from the first reply. */
  async profileTrace(expectedGeneration?: number, quick: Quick = false): Promise<ProfileTrace> {
    const version = 1;
    const headerBytes = 18;
    const recordBytes = 16;
    const maxEvents = 256;
    const malformed = () => new DkError({ error: 'profile trace: malformed reply', kind: 'protocol' });
    const body = Uint8Array.of(version, 0, 0, 0, 0, 0, 0);
    const request = new DataView(body.buffer);
    const events: ProfileTrace['events'] = [];
    let capture: { generation: number; total: number; dropped: number; hz: number } | undefined;
    do {
      const first = events.length;
      request.setUint32(1, capture?.generation ?? expectedGeneration ?? 0);
      request.setUint16(5, first);
      const b = await this.ok(SERVICE_CMD.PROFILE_READ, 'profile trace', body, quick);
      if (b.length < headerBytes || b[0] !== version) throw malformed();
      const view = new DataView(b.buffer, b.byteOffset, b.length);
      const generation = view.getUint32(1);
      const total = view.getUint16(5);
      const dropped = view.getUint32(7);
      const hz = view.getUint32(11);
      const count = view.getUint8(17);
      if (
        generation === 0 ||
        (expectedGeneration !== undefined && generation !== expectedGeneration) ||
        hz === 0 ||
        total > maxEvents ||
        view.getUint16(15) !== first ||
        first + count > total ||
        (count === 0 && first < total) ||
        b.length !== headerBytes + count * recordBytes ||
        (capture &&
          (generation !== capture.generation ||
            total !== capture.total ||
            dropped !== capture.dropped ||
            hz !== capture.hz))
      )
        throw malformed();
      capture ??= { generation, total, dropped, hz };
      for (let i = 0; i < count; i++) {
        const at = headerBytes + i * recordBytes;
        events.push({
          owner: view.getUint32(at),
          startTicks: view.getBigUint64(at + 4).toString(),
          durationTicks: view.getUint32(at + 12),
        });
      }
    } while (events.length < capture.total);
    return { version, generation: capture.generation, hz: capture.hz, dropped: capture.dropped, events };
  }
  /** PROFILE_DSP (debug module): `get` the DSP stats, `start` or `stop` the counters, or `clear` them (a new clear generation). The reply is the state after the op. */
  async profileDsp(op: 'get' | 'start' | 'stop' | 'clear' = 'get', quick: Quick = false): Promise<DspStats> {
    const code = { get: 0, start: 1, stop: 2, clear: 3 }[op];
    const b = await this.ok(SERVICE_CMD.PROFILE_DSP, 'profile dsp', Uint8Array.of(code), quick);
    if (b.length < 20 || b[0] !== 1 || b[3] !== DSP_STATS_ROWS)
      throw new DkError({ error: 'profile dsp: malformed reply', kind: 'protocol' });
    const hasSweep = (b[1]! & 2) !== 0;
    if (hasSweep && b.length < 20 + 4 * DSP_STATS_WORDS)
      throw new DkError({ error: 'profile dsp: malformed reply', kind: 'protocol' });
    const out: DspStats = {
      on: (b[1]! & 1) !== 0,
      generation: b[2]!,
      counts: { sweeps: u32(b, 8), gaps: u32(b, 12), ignored: u32(b, 16) },
    };
    if (hasSweep) {
      const view = new DataView(b.buffer, b.byteOffset, b.length);
      const w = (i: number) => view.getUint32(20 + 4 * i);
      const rows: DspRow[] = [];
      for (let i = 0; i < DSP_STATS_ROWS; i++) {
        const at = 4 + 6 * i;
        rows.push({
          row: i,
          kind: i < 8 ? 'machine' : 'effect',
          calls: w(at),
          sumCycles: (BigInt(w(at + 2)) << 32n) | BigInt(w(at + 1)),
          maxCall: w(at + 3),
          maxBlock: w(at + 4),
        });
      }
      out.sweep = { number: u32(b, 4), blocks: w(0), maxStockBlockDelta: w(1), overruns: w(2), rows };
    }
    return out;
  }
  /**
   * All span rows: the state, then pages of PROFILE_READ. Row layout: 0..M-1 module records, then 3 service phases (early, late, last), then
   * 4 polls, with M = rows - 7.
   */
  async profileAll(quick: Quick = false): Promise<{
    running: boolean;
    traceVersion?: number;
    hz: number;
    elapsedTicks: bigint;
    spans: ProfileSpan[];
    polls: (PollSlot | undefined)[];
  }> {
    const st = await this.profileState('get', quick);
    const modules = st.rows - 7;
    const spans: ProfileSpan[] = [];
    while (spans.length < st.rows) {
      const page = await this.profileRead(spans.length, quick);
      if (page.first !== spans.length || page.rows.length === 0)
        throw new DkError({ error: 'profile read: malformed reply', kind: 'protocol' });
      for (const r of page.rows) {
        const row = spans.length;
        if (row >= st.rows) break;
        const kind = row < modules ? 'module' : row < modules + 3 ? 'phase' : 'poll';
        const index = kind === 'module' ? row : kind === 'phase' ? row - modules : row - modules - 3;
        spans.push({ row, kind: kind as 'module' | 'phase' | 'poll', index, ...r });
      }
    }
    return {
      running: st.running,
      hz: st.hz,
      elapsedTicks: st.elapsedTicks,
      spans,
      polls: st.polls,
      traceVersion: st.traceVersion,
    };
  }
  /** LOGCFG (read): the default log level, the level of each module record (0xff: the default), and whether the debug module is loaded. */
  async logConfig(quick: Quick = false): Promise<LogConfig> {
    return parseLogConfig(await this.ok(SERVICE_CMD.LOGCFG, 'logcfg', Uint8Array.of(0), quick));
  }
  /**
   * LOGCFG (set): the default level (0 to 4) and the level of each of the 8 module records (0 to 4, or 0xff for the default). The levels are
   * in RAM only and start again at each boot. The reply is the state after the set. Needs the debug module (`digikit/debug`).
   */
  async setLogConfig(level: number, modules: number[], quick: Quick = false): Promise<LogConfig> {
    const bad = (v: number, allowDefault: boolean) =>
      !Number.isInteger(v) || v < 0 || (v > 4 && !(allowDefault && v === 0xff));
    if (bad(level, false) || modules.length !== 8 || modules.some((v) => bad(v, true)))
      throw new DkError({
        error: 'logcfg: a level is 0 to 4 (0xff: the default) for 8 module records',
        kind: 'request',
      });
    return parseLogConfig(await this.ok(SERVICE_CMD.LOGCFG, 'logcfg', Uint8Array.of(1, level, ...modules), quick));
  }
  /** LOGCFG op 2: the card log state, or null when the device answers with an error status (a debug module without the card log). */
  async cardLog(quick: Quick = false): Promise<CardLogState | null> {
    const r = await this.request(SERVICE_CMD.LOGCFG, Uint8Array.of(2), quick);
    return r.status === 0 ? parseCardLogState(r.body) : null;
  }
  /** LOGCFG op 3: switch the card log on or off; the reply is the state after the set. */
  async setCardLog(on: boolean, quick: Quick = false): Promise<CardLogState> {
    return parseCardLogState(await this.ok(SERVICE_CMD.LOGCFG, 'logcfg', Uint8Array.of(3, on ? 1 : 0), quick));
  }
  /** LOGCFG op 4: read capability and snapshot. Null means this debug module predates the observer. */
  async viewObserver(quick: Quick = false): Promise<ViewObserverState | null> {
    try {
      const state = parseViewObserverState(await this.ok(SERVICE_CMD.LOGCFG, 'view observer', Uint8Array.of(4), quick));
      if (traceEnabled) await trace('view', { ...state });
      return state;
    } catch (error) {
      if (error instanceof DkError && error.status === 'E_PROTO') return null;
      throw error;
    }
  }
  /** LOGCFG op 5: enable or disable observation, for this boot only. */
  async setViewObserver(on: boolean, quick: Quick = false): Promise<ViewObserverState> {
    return parseViewObserverState(
      await this.ok(SERVICE_CMD.LOGCFG, 'view observer', Uint8Array.of(5, on ? 1 : 0), quick),
    );
  }
  /** LOGCFG op 10: the heap monitor switch. Null means this debug module predates the monitor. */
  async heapMonitor(quick: Quick = false): Promise<boolean | null> {
    try {
      return parseHeapMonitorState(await this.ok(SERVICE_CMD.LOGCFG, 'heap monitor', Uint8Array.of(10), quick));
    } catch (error) {
      if (error instanceof DkError && error.status === 'E_PROTO') return null;
      throw error;
    }
  }
  /** LOGCFG op 11: switch the heap monitor; the debug module keeps the setting across boots. */
  async setHeapMonitor(on: boolean, quick: Quick = false): Promise<boolean> {
    return parseHeapMonitorState(
      await this.ok(SERVICE_CMD.LOGCFG, 'heap monitor', Uint8Array.of(11, on ? 1 : 0), quick),
    );
  }
  /** LOGCFG op 6: check the exact key without arming an observer. Null means older debug. */
  async probeParameter(key: ParameterKey, quick: Quick = false): Promise<ParameterObserverState | null> {
    try {
      return parseParameterObserver(
        await this.ok(SERVICE_CMD.LOGCFG, 'parameter observer', Uint8Array.of(6, ...parameterAddress(key)), quick),
      );
    } catch (error) {
      if (error instanceof DkError && error.status === 'E_PROTO') return null;
      throw error;
    }
  }
  /** LOGCFG op 7: reserve the parameter observer for this key. */
  async startParameterObserver(key: ParameterKey, quick: Quick = false): Promise<ParameterObserverState> {
    return parseParameterObserver(
      await this.ok(SERVICE_CMD.LOGCFG, 'parameter observer', Uint8Array.of(7, ...parameterAddress(key)), quick),
    );
  }
  /** LOGCFG op 8: the active generation's last snapshot. */
  async parameterObserver(quick: Quick = false): Promise<ParameterObserverState> {
    return parseParameterObserver(await this.ok(SERVICE_CMD.LOGCFG, 'parameter observer', Uint8Array.of(8), quick));
  }
  /** LOGCFG op 9: stop only this generation, not a later capture. */
  async stopParameterObserver(generation: number, quick: Quick = false): Promise<void> {
    const body = Uint8Array.of(9, 0, 0, 0, 0);
    new DataView(body.buffer).setUint32(1, generation);
    await this.ok(SERVICE_CMD.LOGCFG, 'parameter observer', body, quick);
  }
  /** The four card log files of the store that exist (rolling and incident, a and b), the older boot first (by the boot_seq in the header), rolling before incident. */
  async readCardLog(): Promise<CardLogFile[]> {
    const out: CardLogFile[] = [];
    const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
    // a chunk read retries while the device writes the file (E_BUSY)
    const chunk = async (path: string, at: number, len: number) => {
      for (let busy = 0; ; busy++) {
        try {
          return await this.read(path, at, len);
        } catch (e) {
          if (!(e instanceof DkError && e.status === 'E_BUSY') || busy >= 5) throw e;
          await sleep(50);
        }
      }
    };
    for (const name of ['a', 'b', 'a-inc', 'b-inc']) {
      const path = `data/digikit/debug/cardlog-${name}.bin`;
      try {
        // header, all chunks, header again: a changed write_no means the file was replaced meanwhile
        let raw: Uint8Array | null = null;
        for (let attempt = 0; attempt < 3 && !raw; attempt++) {
          const head = (await chunk(path, 0, 64)).bytes;
          const parts: Uint8Array[] = [];
          let got = 0;
          for (;;) {
            const { size, bytes } = await chunk(path, got, Math.min(768, CARD_LOG_BYTES - got));
            parts.push(bytes);
            got += bytes.length;
            if (bytes.length === 0 || got >= Math.min(size, CARD_LOG_BYTES)) break;
          }
          const tail = (await chunk(path, 0, 64)).bytes;
          if (head.length >= 16 && tail.length >= 16 && u32(head, 12) === u32(tail, 12)) raw = concat(...parts);
        }
        if (raw) out.push({ ...parseCardLog(raw), raw });
      } catch (e) {
        if (!(e instanceof DkError)) throw e;
        if (e.status === 'E_NOFILE' || e.status === 'E_NOT_FOUND') continue;
        if (e.kind !== 'protocol') throw e; // an unreadable or foreign file (parseCardLog) is skipped
      }
    }
    const rank = (x: CardLogFile) => (x.kind === 'rolling' ? 0 : 1);
    return out.sort((x, y) => x.bootSeq - y.bootSeq || rank(x) - rank(y));
  }
  /** Every event of the log. */
  async readLog(quick: Quick = false): Promise<DkLogEvent[]> {
    const out: DkLogEvent[] = [];
    let from = 0;
    for (;;) {
      const [, newest, events] = await this.logPage(from, quick);
      out.push(...events);
      if (events.length === 0 || events[events.length - 1]!.seq >= newest) return out;
      from = events[events.length - 1]!.seq + 1;
    }
  }

  // ---- usb-fast (docs/plans/usb-fast.md section 5) ---------------------------------------------------------------------------
  /** USB_FAST_NONCE: hand the module 8 bytes; it returns them in the INFO reply of its bulk link, which proves which USB device is on this MIDI port. E_PROTO when usb-fast is not loaded. */
  async usbFastNonce(nonce: Uint8Array): Promise<void> {
    await this.ok(SERVICE_CMD.USB_FAST_NONCE, 'usb-fast nonce', nonce);
  }

  /** USB_FAST 'R' (command 0x37, body 'R'): the reply frames usb-fast queued while the bulk link is OUT only (USB AUDIO/MIDI): zero or more whole frames, oldest first; empty: none pending. */
  async usbFastReplies(): Promise<Uint8Array> {
    // quick: one try with a short timeout, no retries (a retry after a lost reply would lose the frames the device already took out of its queue)
    return this.ok(0x37, 'usb-fast replies', Uint8Array.of(0x52), true);
  }

  /**
   * True when usb-fast reports that the device is not in USB MIDI mode (the wrong-mode bit of `usb_bulk_state`, word 8 of its STATUS reply, command 0x37, a
   * debug aid of the module). False in USB MIDI mode, and when usb-fast is not loaded or does not answer: then no route would help.
   */
  async usbFastWrongMode(): Promise<boolean> {
    try {
      const b = await this.ok(0x37, 'usb-fast status');
      return b.length >= 36 && (((b[32]! << 24) | (b[33]! << 16) | (b[34]! << 8) | b[35]!) & 0x4) !== 0;
    } catch {
      return false;
    }
  }

  // ---- digikit/remote (docs/plans/remote-control.md): the commands of a run-time service module -----------------------------------
  /** REMOTE_STATE: E_PROTO when digikit/remote is not loaded. */
  async remoteState(): Promise<RemoteState> {
    const b = await this.ok(SERVICE_CMD.REMOTE_STATE, 'remote state');
    return { enabled: b[0] === 1, format: b[1]!, turnLimit: b[2]! };
  }
  /** REMOTE_KEY: press (`down`) or release the key with the device file's panel code. */
  async remoteKey(code: number, down: boolean, quick: Quick = false): Promise<void> {
    await this.ok(SERVICE_CMD.REMOTE_KEY, 'remote key', Uint8Array.of(code, down ? 1 : 0), quick);
  }
  /** REMOTE_TURN: one request; the reply is the delta the device took (at most the state's `turnLimit`), the caller sends the rest again. */
  async remoteTurnOnce(encoder: number, delta: number, quick: Quick = false): Promise<number> {
    const part = Math.max(-127, Math.min(127, delta));
    const b = await this.ok(SERVICE_CMD.REMOTE_TURN, 'remote turn', Uint8Array.of(encoder, part & 255), quick);
    return b[0]! > 127 ? b[0]! - 256 : b[0]!;
  }
  /** REMOTE_TURN for a whole delta: sends the rest again after `paceMs` until it is taken. */
  async remoteTurn(encoder: number, delta: number, paceMs = 150): Promise<void> {
    let left = delta;
    let stalled = 0;
    while (left !== 0) {
      const took = await this.remoteTurnOnce(encoder, left);
      left -= took;
      stalled = took === 0 ? stalled + 1 : 0;
      if (stalled > 200) throw new DkError({ error: 'remote turn: the device takes no more', kind: 'device' });
      if (left !== 0) await new Promise((r) => setTimeout(r, paceMs));
    }
  }
  /** REMOTE_RELEASE: let go of every key the module holds (a page sends it when it closes). */
  async remoteRelease(): Promise<void> {
    await this.ok(SERVICE_CMD.REMOTE_RELEASE, 'remote release');
  }
  /**
   * One stock MidiRpc request and the payload of the reply of the same type, taking its turn with the other requests. It is sent once: a write that
   * timed out may have been done, so the caller decides (`RpcFiles` does not repeat one).
   */
  rpc(type: number, payload: Uint8Array = new Uint8Array(), timeoutMs: number = this.timeoutMs): Promise<Uint8Array> {
    if (this.rawPortHeld) return Promise.reject(cancelledError());
    const next = this.turn.then(async () => {
      if (!this.rpcProven) await this.waitRpcService();
      return this.rpcOnce(type, payload, timeoutMs);
    });
    this.turn = next.catch(() => {});
    return next;
  }

  /**
   * After `restart()` the digikit runtime answers while the firmware still shows its intro, and the stock MidiRpc service drops every request until the
   * intro ends (measured on the emulator: a first +Drive request after an install got no reply, the next one did). Before the first stock request of a
   * boot, ask the read-only Screenshot until it answers, so a write is never the request that is lost. Gives up after `RPC_READY_TRIES` tries: the
   * real request then goes out as it would have.
   */
  private async waitRpcService(): Promise<void> {
    for (let i = 0; i < RPC_READY_TRIES; i++) {
      try {
        await this.rpcOnce(RPC_SCREENSHOT, new Uint8Array(), RPC_READY_PROBE_MS);
        break;
      } catch (e) {
        if (!(e instanceof DkError) || e.kind !== 'timeout') throw e;
      }
    }
    this.rpcProven = true;
  }

  private async rpcOnce(type: number, payload: Uint8Array, timeoutMs: number): Promise<Uint8Array> {
    const signal = this.ctl.signal;
    const lost = () =>
      new DkError({ error: `no reply to MidiRpc ${type.toString(16)} from the device`, kind: 'timeout' });
    if (signal.aborted) throw cancelledError();
    await abortable(Promise.resolve(this.t.send(rpcRequest(type, this.takeSeq(), payload))), signal);
    // on the emulator the wait is in emulated time (the probe's signal ends it), `limit.ms` of wall time only guards a dead link
    const wait = async (wallMs: number, stop: AbortSignal) => {
      const deadline = Date.now() + wallMs;
      for (let left = deadline - Date.now(); left > 0; left = deadline - Date.now()) {
        const raw = await abortable(this.t.recv(left, stop), stop);
        if (!raw) break;
        const r = parseRpcReply(raw);
        if (r && r[0] === type) return r[1].slice();
      }
      throw lost();
    };
    if (!this.emulatedProbe) return wait(timeoutMs, signal);
    return this.emulatedProbe(async (limit) => {
      const c = new AbortController();
      const stop = () => c.abort();
      if (signal.aborted || limit.signal.aborted) c.abort();
      signal.addEventListener('abort', stop, { once: true });
      limit.signal.addEventListener('abort', stop, { once: true });
      try {
        return await wait(limit.ms, c.signal);
      } catch (e) {
        if (limit.signal.aborted && !signal.aborted && e instanceof DkError && e.kind === 'cancelled') throw lost();
        throw e;
      } finally {
        signal.removeEventListener('abort', stop);
        limit.signal.removeEventListener('abort', stop);
      }
    }, timeoutMs);
  }

  /** The firmware's own Screenshot (stock MidiRpc 0x04): the 1024 bytes of the OLED shadow buffer (`screenPixel`), taking its turn with the other requests. */
  async screen(): Promise<Uint8Array> {
    const shot = decodeScreen(await this.rpc(RPC_SCREENSHOT));
    if (!shot) throw new DkError({ error: 'screen: unexpected Screenshot reply', kind: 'protocol' });
    return shot.slice();
  }

  /** Upload one file (BEGIN, DATA chunks one after the other, END). `onProgress(sent, total)` follows each acknowledged chunk. */
  async put(
    path: string,
    data: Uint8Array,
    onProgress: (sent: number, total: number) => void = () => {},
  ): Promise<void> {
    const p = concat(text.encode(path), Uint8Array.of(0));
    await this.needFileHash();
    const hash = fileHash(data);
    try {
      await this.ok(GCMD.BEGIN, 'begin', concat(p, be32(data.length), hash));
      if (this.depth === 1) {
        for (let off = 0; off < data.length; off += this.chunk) {
          const part = data.subarray(off, Math.min(data.length, off + this.chunk));
          // a request that timed out is sent again (the device takes the exact repeat of the last chunk as done)
          await this.ok(GCMD.DATA, `data at ${off}`, concat(be32(off), part));
          onProgress(off + part.length, data.length);
        }
      } else {
        // `depth` requests in flight, WINDOW_CHUNKS under one turn (the window drains between turns, so another request waits for 8 chunks at most)
        for (let at = 0; at < data.length;) {
          const chunks: { off: number; body: Uint8Array }[] = [];
          for (let off = at; off < data.length && chunks.length < WINDOW_CHUNKS; off += this.chunk) {
            chunks.push({ off, body: concat(be32(off), data.subarray(off, Math.min(data.length, off + this.chunk))) });
          }
          await this.withTurn((signal) =>
            this.dataWindow(
              chunks,
              (i) => onProgress(chunks[i]!.off + chunks[i]!.body.length - 4, data.length),
              signal,
            ),
          );
          at = chunks[chunks.length - 1]!.off + this.chunk;
        }
      }
      if (data.length === 0) onProgress(0, 0);
      try {
        await this.ok(GCMD.END, 'end');
      } catch (e) {
        // A lost END reply, then E_STATE for the repeat: the first END committed. Look the file up.
        if (!(e instanceof DkError && e.status === 'E_STATE')) throw e;
        const have = (await this.list()).some((x) => x.path === path && x.hash === hexOf(hash));
        if (!have) throw e;
      }
    } catch (e) {
      if (!(e instanceof DkError && (e.kind === 'transport' || e.kind === 'timeout')))
        await this.abort().catch(() => {});
      throw e;
    }
  }

  /**
   * After `restart()`: wait until the device has booted again and its UI loop runs. With the debug module loaded a reboot is seen in the log: the old
   * boot's log holds the RESTART request (an UPLOAD event whose first argument is the command), the new boot's log starts with BOOT_START and never saw
   * it; then FW_READY (first UI-loop pass, the stock MidiRpc service answers). A runtime older than FW_READY logs only UI_FIRST: FW_READY_GRACE_MS of
   * clock time after UI_FIRST without FW_READY ends the wait. `opts.until: 'boot'` ends the wait at BOOT_START instead (a test of a crash, a fault or the boot itself). Without the
   * log (INFO has no LOG capability) the device is taken as booted when it answers again after a failed read (the port is silent while it resets); with
   * `opts.requireBootEvidence` it must show a new boot in the INFO boot report instead (a changed counter, or the stable flag gone; an answer after a silent first probe
   * counts when the report is not stable yet). Every request goes through `probe` (2 s emulated on the emulator, 1 s on hardware), so a request lost while the device resets costs one probe, not
   * `timeoutMs` of the session. Time is the session clock (`timeoutMs` in its ms; default `wallClock`).
   * `opts.signal` cancels the wait; `opts.stillBooting()` extends the deadline.
   */
  async waitForBoot(timeoutMs = BOOT_WAIT_MS, opts: BootWaitOptions = {}): Promise<void> {
    await this.waitBooted(timeoutMs, opts);
  }

  /** `waitForBoot` (until 'ready'), then MODULES once (the modules of the selection load before UI_FIRST); a failing MODULES is retried for `loadedTimeoutMs` (default 20 s) of the session clock. */
  async waitForRestart(
    opts: BootWaitOptions & { timeoutMs?: number; loadedTimeoutMs?: number } = {},
  ): Promise<DkModule[]> {
    await this.waitBooted(opts.timeoutMs ?? BOOT_WAIT_MS, { ...opts, until: 'ready' });
    return poll(
      this.sessionClock,
      async () => {
        if (opts.signal?.aborted) throw cancelledError();
        // one probe, like INFO and LOG: a lost reply costs the probe bound, and `poll` asks again
        return this.probe((q) => this.modules(q), opts.probeTimeoutMs ?? true);
      },
      () => true,
      {
        withinMs: opts.loadedTimeoutMs ?? 20_000,
        intervalMs: opts.pollMs ?? this.sessionClock.pollMs ?? WALL_POLL_MS,
        message: 'MODULES after the restart',
        retry: (e) => !(e instanceof DkError && e.kind === 'cancelled'),
        hangMs: opts.hangMs,
      },
    );
  }

  private async waitBooted(timeoutMs: number, opts: BootWaitOptions): Promise<void> {
    const clock = this.sessionClock;
    const pollMs = opts.pollMs ?? clock.pollMs ?? WALL_POLL_MS;
    const untilBoot = opts.until === 'boot';
    const quick: Quick = opts.probeTimeoutMs ?? true;
    const stuck = stuckGuard('boot wait', opts.hangMs ?? DEFAULT_HANG_MS, clock);
    // The budget counts forward clock time only (as `poll` does): a clock that drops (a daemon restore) adds nothing and does not restart it.
    let elapsed = 0;
    let lastNow: number | undefined;
    let last = 'no answer';
    let silent = false;
    // The log is read once from the start of the boot, then from the cursor; the flags describe the current boot's events read so far.
    let cursor: LogCursor | null = null;
    let asked = false;
    let started = false;
    let ready = false;
    let before: DkBootReport | undefined = opts.bootBefore; // the boot report of the old boot (given, or INFO answered before any silence)
    let uiFirstAt: number | undefined; // elapsed clock time when UI_FIRST of this boot was first seen
    for (;;) {
      if (opts.signal?.aborted) throw cancelledError();
      const now = await clock.now();
      await stuck(now);
      if (lastNow !== undefined) elapsed += Math.max(0, now - lastNow);
      lastNow = now;
      if (opts.stillBooting?.()) {
        elapsed = 0; // the budget starts again; so does the FW_READY grace window
        if (uiFirstAt !== undefined) uiFirstAt = 0;
      }
      if (elapsed >= timeoutMs) break;
      try {
        const info = await this.probe((q) => this.info(q), quick);
        if (hasCap(info, 'LOG')) {
          if (cursor === null) {
            cursor = new LogCursor(
              { logPage: (from, q) => this.logPage(from, q) },
              { probe: (run) => this.probe(run, quick) },
            );
            cursor.fromBoot();
          }
          const read = await cursor.read();
          if (read.newBoot) {
            asked = false;
            started = false;
            ready = false;
            uiFirstAt = undefined;
          }
          for (const e of read.events) {
            if (e.kind === LOG_KIND.UPLOAD && e.args[0] === GCMD.RESTART) {
              if ((e.flags & 1) !== 0 && e.args[1] !== 0)
                throw new DkError({
                  error: `the runtime refused the restart (status ${e.args[1]! | 0}; a card transfer is in flight, try again)`,
                  kind: 'refused',
                });
              asked = true;
            } else if (e.kind === LOG_KIND.BOOT_START) started = true;
            else if (e.kind === LOG_KIND.UI_FIRST) uiFirstAt ??= elapsed;
            else if (e.kind === LOG_KIND.FW_READY) ready = true;
          }
          if (started && !asked) {
            if (untilBoot || ready || (uiFirstAt !== undefined && elapsed - uiFirstAt >= FW_READY_GRACE_MS)) return;
            last = 'the new boot has not reached its UI loop';
          } else last = 'the old boot still runs';
        } else if (opts.requireBootEvidence) {
          // Without the debug module the boot report of INFO is the evidence (counter and stable flag, see `bootChanged`).
          const now = info.boot;
          if (now === undefined) last = 'INFO answered without a boot log or a boot report';
          else if (before === undefined && !silent) {
            before = now;
            last = 'the old boot still runs';
          } else if (before === undefined ? !now.stable : bootChanged(before, now)) return;
          else last = 'the boot report did not change';
        } else if (silent) return;
        else last = 'the old boot still runs';
      } catch (e) {
        if (e instanceof DkError && e.kind === 'cancelled') throw e;
        silent = true;
        if (e instanceof DkError && e.kind === 'device' && e.status === 'E_PROTO') throw e;
        last = e instanceof Error ? e.message : String(e);
        if (e instanceof DkError && e.kind === 'refused') throw e;
      }
      await clock.pause(pollMs);
      if (opts.signal?.aborted) throw cancelledError();
    }
    throw new DkError({ error: `no new boot within ${Math.round(timeoutMs / 1000)} s (${last})`, kind: 'timeout' });
  }
}

/**
 * Is `now` the boot report of a later boot than `before`? The counter is the value the record held when the boot began and a boot that does not stay up
 * for the stable period leaves it raised, so the next boot starts with another value; a boot that was stable cleared it, and a new boot is not stable yet.
 */
function bootChanged(before: DkBootReport, now: DkBootReport): boolean {
  return now.counter !== before.counter || (before.stable && !now.stable);
}

/** The size of a .dkm header (docs/design/digikit-dkm.md). */
export const HEADER_BYTES = 0xa0;
/** The most bytes one READ returns. */
export { READ_MAX };

/**
 * Has the device booted since its RESTART was answered? True: this log has no RESTART request (a new boot, with BOOT_START); false: the
 * old boot still runs or nothing booted. Throws `DkError` kind "refused" when the runtime refused the restart.
 */
export function restarted(events: DkLogEvent[]): boolean {
  let asked = false;
  for (const e of events) {
    if (e.kind === LOG_KIND.UPLOAD && e.args[0] === GCMD.RESTART) {
      if ((e.flags & 1) !== 0 && e.args[1] !== 0)
        throw new DkError({
          error: `the runtime refused the restart (status ${e.args[1]! | 0}; a card transfer is in flight, try again)`,
          kind: 'refused',
        });
      asked = true;
    }
  }
  if (asked) return false;
  return events.some((e) => e.kind === LOG_KIND.BOOT_START);
}

export { bytesOfHex, hexOf };
