import type { LogKindName, RuntimeEvent, RuntimeEvents, Clock, WaitRecord } from '@digi/dk-session';
import { pollUntil, waitClock, type Input, type Key, type Session, type StackView } from '../index.ts';
import { appendFileSync } from 'node:fs';
import { recordPhase } from '../emulator/timing.ts';

// Diagnostic: DIGI_VIEWLOG=PATH (or 1: out/traces/viewlog.ndjson) appends the view stack (object:class:opaque, top first) before and after each tap and turn.
const viewLog = process.env.DIGI_VIEWLOG
  ? process.env.DIGI_VIEWLOG === '1'
    ? new URL('../../../../out/traces/viewlog.ndjson', import.meta.url).pathname
    : process.env.DIGI_VIEWLOG
  : undefined;

/** What a `Ui` call waits for after its input. */
export type Until =
  | { event: LogKindName; match?: (e: RuntimeEvent) => boolean; withinMs?: number }
  | { state: () => Promise<unknown>; done: (v: any) => boolean; withinMs?: number; what?: string }
  | { drained: true; withinMs?: number } // status.cf.input_pending === 0 && status.scheduled_inputs === 0
  // The firmware's view stack (guest memory, no debug module): `'changed'` is any change of the stack since just before the input (a view opened, closed or replaced);
  // a function sees the stack now (top view first) and before the input. Use it after an input that opens or closes a view (SETTINGS, a YES/NO modal, a pattern list);
  // a change inside one view (a cursor, a knob) has no stack change: wait for its own state or time.
  | { view: 'changed' | ((now: StackView[], before: StackView[]) => boolean); withinMs?: number; what?: string }
  | { ms: number; why: string }; // explicit fixed wait

/** What identifies a view stack: the objects and classes, top first. */
export const stackKey = (stack: StackView[]): string => stack.map((v) => `${v.view}:${v.vptr}`).join(',');

const untilKind = (until: Until): string =>
  'event' in until
    ? 'event'
    : 'state' in until
      ? 'state'
      : 'drained' in until
        ? 'drained'
        : 'view' in until
          ? 'view'
          : 'time';

/** Panel inputs and the waits after them, over one `Input`; the waits use the clock and the events of `rt.listen()`. */
export class Ui {
  private readonly input: Input;
  private readonly clock: Clock;
  private readonly events: () => RuntimeEvents | undefined;
  private readonly record: (r: WaitRecord) => void;
  private readonly session: Pick<Session, 'status'>;
  private readonly views: (() => Promise<StackView[]>) | undefined;

  constructor(
    input: Input,
    clock: Clock,
    events: () => RuntimeEvents | undefined,
    record: (r: WaitRecord) => void,
    session: Pick<Session, 'status'>,
    views?: () => Promise<StackView[]>,
  ) {
    this.views = views;
    this.input = input;
    this.clock = clock;
    this.events = events;
    this.record = record;
    this.session = session;
  }

  async tap(key: Key, opts: { until: Until; holdMs?: number; held?: Key }): Promise<void> {
    const { until, holdMs = 20, held } = opts;
    const start = performance.now();
    const before = await this.stackBefore(until);
    const logged = await this.logStack('before', `tap ${key}`, until);
    try {
      if (held !== undefined) await this.input.button(held, true);
      try {
        await this.input.tap(key, holdMs);
      } finally {
        if (held !== undefined) await this.input.button(held, false);
      }
      await this.wait(until, before);
      if (logged) await this.logStack('after', `tap ${key}`, until);
    } finally {
      recordPhase('ui.tap', performance.now() - start, { key, until: untilKind(until) });
    }
  }

  async turn(encoder: Key, detents: number, opts: { until: Until }): Promise<void> {
    const start = performance.now();
    const before = await this.stackBefore(opts.until);
    const logged = await this.logStack('before', `turn ${encoder}`, opts.until);
    try {
      await this.input.turn(encoder, detents);
      await this.wait(opts.until, before);
      if (logged) await this.logStack('after', `turn ${encoder}`, opts.until);
    } finally {
      recordPhase('ui.turn', performance.now() - start, { key: encoder, until: untilKind(opts.until) });
    }
  }

  private async logStack(phase: 'before' | 'after', input: string, until: Until): Promise<boolean> {
    if (!viewLog || !this.views) return false;
    const stack = await this.views();
    appendFileSync(
      viewLog,
      `${JSON.stringify({ phase, input, until: untilKind(until), ms: await this.clock.now(), stack: stack.map((v) => `${v.view.toString(16)}:${v.vptr.toString(16)}:${v.opaque}`) })}\n`,
    );
    return true;
  }

  /** The firmware's view stack now (top view first); a flow takes it before the input that opens a dialog and waits for the stack to return to it. */
  async stack(): Promise<StackView[]> {
    if (!this.views) throw new Error('this Ui has no view stack reader');
    return this.views();
  }

  private async stackBefore(until: Until): Promise<StackView[] | undefined> {
    if (!('view' in until)) return undefined;
    if (!this.views) throw new Error('this Ui has no view stack reader');
    return this.views();
  }

  /** `before` is the stack before the input (taken by `tap` and `turn`); a bare `wait({ view })` reads it now, so it waits for the next change. */
  async wait(until: Until, before?: StackView[]): Promise<void> {
    if ('view' in until) {
      const read = this.views;
      if (!read) throw new Error('this Ui has no view stack reader');
      const was = before ?? (await read());
      const match =
        until.view === 'changed'
          ? (now: StackView[]) => stackKey(now) !== stackKey(was)
          : (now: StackView[]) => (until.view as Function)(now, was);
      await pollUntil(this.clock, read, match, {
        withinMs: until.withinMs ?? 5000,
        message: until.what ?? 'view stack change',
        intervalMs: 50,
        onWait: this.record,
      });
    } else if ('event' in until) {
      const events = this.events();
      if (!events) throw new Error('call rt.listen() before waiting on an event');
      await events.until(until.event, until.match, { withinMs: until.withinMs ?? 2000 });
    } else if ('state' in until) {
      await pollUntil(this.clock, until.state, until.done, {
        withinMs: until.withinMs ?? 30_000,
        message: until.what ?? 'state',
        intervalMs: 50,
        onWait: this.record,
      });
    } else if ('drained' in until) {
      await pollUntil(
        this.clock,
        async () => {
          const status = await this.session.status();
          return status.cf.input_pending === 0 && status.scheduled_inputs === 0;
        },
        Boolean,
        { withinMs: until.withinMs ?? 30_000, message: 'inputs drained', intervalMs: 50, onWait: this.record },
      );
    } else {
      const start = performance.now();
      const clockStart = await this.clock.now();
      await waitClock(this.clock, until.ms);
      this.record({
        kind: 'time',
        what: until.why,
        clockMs: (await this.clock.now()) - clockStart,
        wallMs: performance.now() - start,
        ok: true,
      });
    }
  }

  /** The same Ui over another input (remote, probe). */
  with(input: Input): Ui {
    return new Ui(input, this.clock, this.events, this.record, this.session, this.views);
  }
}
