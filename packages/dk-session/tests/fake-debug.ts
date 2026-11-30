import { DkSession, decode8in7, encode8in7 } from '@digi/dk-session';

const PREFIX = [0xf0, 0x7d, 0x64, 0x6b, 1];
const concat = (...p: Uint8Array[]) => Uint8Array.from(Buffer.concat(p.map((x) => Buffer.from(x))));

/** A debug-module reply frame: the command with its reply bit, the request's seq, the status byte and the body. */
export const reply = (cmd: number, seq: number, status: number, body: number[] = []) =>
  concat(
    Uint8Array.from(PREFIX),
    Uint8Array.of(cmd | 0x40, seq),
    encode8in7(Uint8Array.of(status & 255, ...body)),
    Uint8Array.of(0xf7),
  );

export interface FakeRequest {
  cmd: number;
  body: number[];
}

export interface FakeAnswer {
  status?: number;
  body?: number[];
}

/**
 * The debug transport of a `DkSession` (`send`, `recv`) with a device behind it: every request is recorded in `requests` and
 * answered, in order, by `answer` (the request and its 1-based count). A reply that `answer` leaves empty is status 0, no body.
 */
export class FakeDebug {
  requests: FakeRequest[] = [];
  queue: Uint8Array[] = [];
  readonly #answer: (request: FakeRequest, count: number) => FakeAnswer;

  constructor(answer: (request: FakeRequest, count: number) => FakeAnswer) {
    this.#answer = answer;
  }

  send(msg: Uint8Array) {
    const request = { cmd: msg[5]!, body: [...decode8in7(msg.subarray(7, msg.length - 1))] };
    this.requests.push(request);
    const answer = this.#answer(request, this.requests.length);
    this.queue.push(reply(msg[5]!, msg[6]!, answer.status ?? 0, answer.body ?? []));
  }

  async recv() {
    return this.queue.shift() ?? null;
  }

  /** A session over this device with the short timeout the tests use. */
  session(): DkSession {
    return new DkSession(this, { timeoutMs: 200 });
  }
}
