// The calibration setup of a track on a device with the debug module: its machine or filter type, set through the firmware's own kit commit in the UI task
// (SETUP, dkupload-core.ts `DkSession.setup`) and awaited on the log event SETUP_DONE, never on a fixed time.
import { DkError, type DkModule, type DkSession } from './dkupload-core.ts';
import { LOAD_STATUS, STATUS } from './gen_proto.ts';
import type { RuntimeEvents } from './runtime-events.ts';
import type { Clock } from './waits.ts';

/** What the runner needs: each call returns once the firmware has performed the change, and throws `SetupRefused` when it did not take. */
export interface TrackSetup {
  setMachine(track: number, type: number): Promise<SetupDone>;
  setFilter(track: number, type: number): Promise<SetupDone>;
}

export interface SetupDone {
  seq: number;
  /** 0 */
  status: number;
}

/**
 * SETUP_DONE came with a status other than 0: `status` is the runtime's code. -46: a type no chooser offers. -53: the firmware kept the old type (the machine permit
 * refused it on that track, the project's settings mode makes the setter skip the write, or the read-back differs) or there is no project. -72: the debug module
 * was unloaded with the request queued. A request made before the module's track watch has its baseline is refused at once with -53 (a DkError, not this).
 */
export class SetupRefused extends Error {
  readonly status: number;
  constructor(what: string, track: number, type: number, status: number) {
    super(`setup ${what} track ${track} type ${type}: refused, status ${status}`);
    this.name = 'SetupRefused';
    this.status = status;
  }
}

/** The status the core used to answer for a machine type no chooser offers (`E_RANGE`): the host answers it for a run-time type that no module has loaded. The code is the generated table's (`gen_proto.ts`, from `runtime/core/abi.toml`). */
const E_RANGE = [...STATUS, ...LOAD_STATUS].find(([, name]) => name === 'E_RANGE')![0];

/**
 * The first run-time machine type of the devices with a SHARC DSP: `dynamic_first` of `runtime/platform/rows/types.toml`, 16 on both (a host test keeps it equal to that
 * file). Types below it are stock or built-in rows. A device with another first (the peer-CPU device's stock ids run to 44) gives it as `runTime.first`.
 */
export const RUN_TIME_TYPE_FIRST = 16;

/**
 * `events` must be listening (`events.listen()`) before the first call, so that no SETUP_DONE can pass between the request and the wait. One request
 * is in flight at a time: the debug module answers E_BUSY to a second one, and these calls wait for their own.
 */
export function trackSetup(
  dk: Pick<DkSession, 'setup'> & Partial<Pick<DkSession, 'modules'>>,
  events: Pick<RuntimeEvents, 'until'>,
  {
    withinMs = 5000,
    ready,
    runTime: runTimeOpt,
  }: {
    withinMs?: number;
    /**
     * The core takes any run-time machine type of the device (a row nobody loaded plays as type 0), so the host checks that a module has loaded it: a machine type from
     * `first` on is looked up in the MODULES reply (`modules`, read for each such request) and refused with status -46 before SETUP when none has it. Types below `first`
     * (the stock ones) are not asked about. The check is on by default (`first` is `RUN_TIME_TYPE_FIRST`, the types come from `dk.modules()`), so every caller gets it;
     * `false` turns it off (a test of the core's own refusal) and an object sets another `first` or reply.
     */
    runTime?: { first: number; modules: () => Promise<Pick<DkModule, 'types'>[]> } | false;
    /**
     * The debug module refuses SETUP with E_STATE until its track watch has its baseline (about 2 s after the first UI pass, so after every restart): with a
     * clock the request is repeated every 100 ms of it until it is taken or `withinMs` have passed.
     */
    ready?: { clock: Clock; withinMs: number };
  } = {},
): TrackSetup {
  const runTime =
    runTimeOpt === false
      ? undefined
      : (runTimeOpt ?? (dk.modules ? { first: RUN_TIME_TYPE_FIRST, modules: () => dk.modules!() } : undefined));
  const request = async (what: 'machine' | 'filter', track: number, type: number): Promise<number> => {
    if (!ready) return dk.setup(what, track, type);
    const start = await ready.clock.now();
    for (;;) {
      try {
        return await dk.setup(what, track, type);
      } catch (e) {
        if (!(e instanceof DkError) || e.status !== 'E_STATE' || (await ready.clock.now()) - start >= ready.withinMs)
          throw e;
        await ready.clock.pause(100);
      }
    }
  };
  const run = async (what: 'machine' | 'filter', track: number, type: number): Promise<SetupDone> => {
    if (
      what === 'machine' &&
      runTime &&
      type >= runTime.first &&
      !(await runTime.modules()).some((m) => m.types.includes(type))
    )
      throw new SetupRefused(what, track, type, E_RANGE);
    const seq = await request(what, track, type);
    const e = await events.until('SETUP_DONE', (x) => x.fields.seq === seq, { withinMs });
    const status = Number(e.fields.status);
    if (status !== 0) throw new SetupRefused(what, track, type, status);
    return { seq, status };
  };
  return {
    setMachine: (track, type) => run('machine', track, type),
    setFilter: (track, type) => run('filter', track, type),
  };
}
