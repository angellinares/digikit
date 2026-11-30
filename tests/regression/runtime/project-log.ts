import { LogCursor, runtimeEvent, type Clock, type DkSession, type RuntimeEvent } from '@digi/dk-session';
import { pollUntil } from '@digi/test-support';

/** Protocol calls on the paused emulator (`CardRig.usb` of a runtime). */
export type ProtocolRun = <T>(run: (dk: DkSession) => Promise<T>) => Promise<T>;

/**
 * The events of the runtime log kept in a list, so a test can look at an event after a wait for another one (`RuntimeEvents.until` drops what it passes). `since` of every call is a
 * `mark()` taken before the action. Module messages (`dk_log` of a module, MOD_LOG) arrive only for a module whose log level is raised: `watch` names those modules (by id) and
 * `raise()` sets them again after a load, which gives the module a new record.
 */
export class ProjectLog {
  private readonly cursor: LogCursor;
  private readonly list: RuntimeEvent[] = [];
  private readonly usb: ProtocolRun;
  private readonly clock: Clock;
  private readonly watch: string[];

  private constructor(usb: ProtocolRun, clock: Clock, watch: string[]) {
    this.usb = usb;
    this.clock = clock;
    this.watch = watch;
    this.cursor = new LogCursor({ logPage: (from, quick) => usb((dk) => dk.logPage(from, quick)) });
  }

  /** The log from the newest event on. */
  static async open(usb: ProtocolRun, clock: Clock, watch: string[] = []): Promise<ProjectLog> {
    const log = new ProjectLog(usb, clock, watch);
    await log.cursor.fromNewest();
    await log.raise();
    return log;
  }

  /** The log of a boot that just started: from its first event. */
  static async openBoot(usb: ProtocolRun, clock: Clock, watch: string[] = []): Promise<ProjectLog> {
    const log = new ProjectLog(usb, clock, watch);
    log.cursor.fromBoot();
    await log.raise();
    return log;
  }

  /** The log level of the watched modules that are loaded goes to DEBUG (3); the other levels stay. */
  async raise(): Promise<void> {
    if (!this.watch.length) return;
    await this.usb(async (dk) => {
      const config = await dk.logConfig();
      const levels = [...config.modules];
      for (const m of await dk.modules())
        if (this.watch.includes(m.name) && m.index < levels.length) levels[m.index] = 3;
      await dk.setLogConfig(config.level, levels);
    });
  }

  /** Read what is new; true when the cursor saw a new boot (the list then holds only the new boot's events). */
  async pump(): Promise<boolean> {
    const r = await this.cursor.read();
    if (r.lost > 0) throw new Error(`the runtime log lost ${r.lost} events before they were read`);
    if (r.newBoot) this.list.length = 0;
    this.list.push(...r.events.map(runtimeEvent));
    return r.newBoot;
  }

  /** The place in the list to pass as `since`: after everything read so far. */
  async mark(): Promise<number> {
    await this.pump();
    return this.list.length;
  }

  /** The events of `kind` (all that match) from `since` on, as read so far (call `pump` or a wait first). */
  all(kind: string, match: (e: RuntimeEvent) => boolean = () => true, since = 0): RuntimeEvent[] {
    return this.list.slice(since).filter((e) => e.kind === kind && match(e));
  }

  /** `MOD_LOG` lines of a module message (`dk_log` text) from `since` on: the `value` of each. */
  messages(msg: string, since = 0): number[] {
    return this.all('MOD_LOG', (e) => e.fields.msg === msg, since).map((e) => Number(e.fields.value) >>> 0);
  }

  /** The first event of `kind` that matches, from `since` on; waits in emulated time. */
  async until(
    kind: string,
    match: (e: RuntimeEvent) => boolean,
    { since = 0, withinMs = 30_000, what = kind }: { since?: number; withinMs?: number; what?: string } = {},
  ): Promise<RuntimeEvent> {
    const found = await pollUntil(
      this.clock,
      async () => {
        await this.pump();
        return this.all(kind, match, since)[0];
      },
      (e) => e !== undefined,
      { withinMs, message: () => `the event ${what} (seen from ${since}: ${this.summary(since)})`, intervalMs: 50 },
    );
    return found!;
  }

  /** A short account of the events read from `since` on: the count of each kind, then the last few events. */
  summary(since = 0): string {
    const tail = this.list.slice(since);
    const counts = new Map<string, number>();
    for (const e of tail) counts.set(e.kind, (counts.get(e.kind) ?? 0) + 1);
    const last = tail
      .filter((e) => e.kind.startsWith('PROJECT_'))
      .concat(tail.slice(-3))
      .map((e) => `${e.kind} ${JSON.stringify(e.fields)}`);
    return `${tail.length} events [${[...counts].map(([k, n]) => `${k} x${n}`).join(', ')}]; last: ${last.join(' | ') || 'none'}`;
  }

  /** The events seen so far from `since` on, one per line (for a failure message). */
  seen(since = 0): string {
    return this.list
      .slice(since)
      .map((e) => `#${e.seq} ${e.kind} ${JSON.stringify(e.fields)}`)
      .join('\n');
  }
}

/** `PROJECT_SAVED`, `PROJECT_LOADED` of `slot`. */
export const forSlot = (slot: number) => (e: RuntimeEvent) => Number(e.args[0]) === slot;
