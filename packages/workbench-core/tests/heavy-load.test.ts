import { describe, expect, it } from 'vitest';
import { PollTimeout, type Clock, type HeapSample, type RuntimeEvent } from '@digi/dk-session';
import { drainHeap, HeapWatch } from '../src/audition/heavy-heap.ts';
import { HeavyLoad, type HeavyStep } from '../src/audition/heavy-load.ts';
import { heavySteps, missingModules, type ScenarioPanel } from '../src/audition/heavy-scenario.ts';
import { SCRATCH_NAME } from '../src/audition/scratch-slot.ts';
import type { ConfirmPolicy } from '../src/audition/confirm-policy.ts';
import { uploadHeavySet } from '../src/audition/heavy-upload.ts';
import { heavyPlan, type HeavySpec } from '../src/audition/heavy-samples.ts';

/** A clock whose pause advances its own time and yields one macrotask, so a step that needs no pause finishes first. */
function fakeClock(): Clock & { at: number } {
  const clock = {
    at: 0,
    now: async () => clock.at,
    pause: async (ms: number) => {
      clock.at += ms;
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
  };
  return clock as Clock & { at: number };
}

const sample = (free: number, largest = free, flags = 0): HeapSample => ({
  free,
  largest,
  cut: (flags & 1) !== 0,
  bad: (flags & 2) !== 0,
});

/** Heap samples that arrive in batches, one batch per collection. */
const batches = (...all: HeapSample[][]) => {
  const queue = [...all];
  return new HeapWatch(async () => ({ samples: queue.shift() ?? [], lost: false }));
};

const step = (name: string, run: HeavyStep['run'], withinMs = 5000): HeavyStep => ({ name, run, withinMs });

describe('HeapWatch', () => {
  it('keeps the lowest free heap and largest block, and the flags of any sample', async () => {
    const watch = batches([sample(900, 500), sample(700, 600, 1)], [sample(800, 100, 2)], []);
    expect(await watch.collect()).toBe(700);
    expect(await watch.collect()).toBe(800);
    expect(await watch.collect()).toBeNull();
    expect(watch.summary()).toEqual({ samples: 3, minFree: 700, minLargest: 100, cut: true, bad: true, lost: false });
  });

  it('reads HEAP_CHANGED events without taking other events, and reports a log that lost events', async () => {
    const accepted: boolean[] = [];
    const events = {
      tryUntil: async (kind: string, match: (e: RuntimeEvent) => boolean) => {
        expect(kind).toBe('HEAP_CHANGED');
        for (const free of [300, 200])
          accepted.push(match({ kind: 'HEAP_CHANGED', args: [0, free, free] } as unknown as RuntimeEvent));
        return null;
      },
    };
    const watch = new HeapWatch(drainHeap(events));
    expect(await watch.collect()).toBe(200);
    expect(accepted).toEqual([false, false]); // nothing is taken from the queue
    const lossy = new HeapWatch(
      drainHeap({
        tryUntil: async () => {
          throw new Error('events: the log lost 12 events before they were read');
        },
      }),
    );
    await lossy.collect();
    expect(lossy.summary().lost).toBe(true);
  });
});

describe('HeavyLoad', () => {
  it('runs every step in order and reports each result with the heap low of the step', async () => {
    const order: string[] = [];
    const runner = new HeavyLoad({ clock: fakeClock(), heap: batches([sample(500)], [sample(400)]) });
    const report = await runner.run([
      step('a', async () => (order.push('a'), { n: 1 })),
      step('b', async () => void order.push('b')),
    ]);
    expect(order).toEqual(['a', 'b']);
    expect(report.outcome).toBe('pass');
    expect(report.steps.map((s) => [s.name, s.outcome, s.heapMinFree])).toEqual([
      ['a', 'pass', 500],
      ['b', 'pass', 400],
    ]);
    expect(report.steps[0]!.detail).toEqual({ n: 1 });
    expect(report.heap.minFree).toBe(400);
  });

  it('stops at the first failure, names it, and runs nothing after it', async () => {
    const ran: string[] = [];
    const runner = new HeavyLoad({ clock: fakeClock(), heap: batches() });
    const report = await runner.run([
      step('a', async () => void ran.push('a')),
      step('b', async () => {
        throw new Error('the list that opened is a SAVE AS list');
      }),
      step('c', async () => void ran.push('c')),
    ]);
    expect(ran).toEqual(['a']);
    expect(report).toMatchObject({ outcome: 'fail', stoppedAt: 'b', skipped: ['c'] });
    expect(report.steps[1]!.error).toMatch(/SAVE AS list/);
  });

  it('reports a step that gives no result within its bound as a stall, and does not retry it', async () => {
    let calls = 0;
    const runner = new HeavyLoad({ clock: fakeClock(), heap: batches() });
    const report = await runner.run([
      step(
        'save',
        async () => {
          calls++;
          await new Promise(() => {});
        },
        3000,
      ),
    ]);
    expect(calls).toBe(1);
    expect(report).toMatchObject({ outcome: 'stall', stoppedAt: 'save' });
    expect(report.steps[0]!.error).toMatch(/save: no result within 3 s/);
  });

  it('reads a missing runtime event and a poll timeout as stalls, not failures', async () => {
    for (const error of [new Error('SAVE PROJECT: no PROJECT_SAVED within 30 s.'), new PollTimeout('view')]) {
      const report = await new HeavyLoad({ clock: fakeClock(), heap: batches() }).run([
        step('x', async () => {
          throw error;
        }),
      ]);
      expect(report.outcome).toBe('stall');
    }
  });

  it('still reports a step when the heap cannot be read after it', async () => {
    const heap = new HeapWatch(async () => {
      throw new Error('link gone');
    });
    const report = await new HeavyLoad({ clock: fakeClock(), heap }).run([step('x', async () => {})]);
    expect(report.steps[0]).toMatchObject({ outcome: 'pass', heapMinFree: null });
  });
});

describe('heavy scenario steps', () => {
  /** The slot an automatic choice takes on a device with 128 slots and the fake tables below. */
  const SCRATCH = { slot: 100, name: SCRATCH_NAME };
  const device = { device: 'dev', slotCount: 128 };
  const steps = (panel: ScenarioPanel, more: Partial<Parameters<typeof heavySteps>[0]> = {}) =>
    heavySteps({ panel, upload, uploadBytes: 100, ...device, ...more });

  /** A panel that records the flows and the policies they got, and shows a slot table (`named`: slot to name, the others are `P<n>`). */
  function fakePanel(slots: number[], current: number, failOn?: string, named: Record<number, string> = {}) {
    const calls: string[] = [];
    const policies: ConfirmPolicy[] = [];
    const table = slots.map((slot) => ({ slot, name: named[slot] ?? `P${slot + 1}` }));
    const flow = (name: string) => async () => {
      calls.push(name);
      if (failOn === name.split(' ')[0]) throw new Error(`${name} failed`);
    };
    const panel = {
      quiesce: async (policy?: ConfirmPolicy) => (policy && policies.push(policy), undefined),
      snapshot: async () => ({ current, slots: table }),
      createNew: async (o?: { policy: ConfirmPolicy }) => (policies.push(o!.policy), flow('create')()),
      saveAs: async (slot: number, o?: { policy: ConfirmPolicy }) => {
        policies.push(o!.policy);
        await flow(`saveAs ${slot}`)();
        if (!table.some((entry) => entry.slot === slot)) table.push({ slot, name: SCRATCH.name });
        return {} as never;
      },
      saveCurrent: async () => (calls.push('save'), { slot: SCRATCH.slot, name: SCRATCH.name }),
      load: async (slot: number, o?: { policy: ConfirmPolicy }) => (
        policies.push(o!.policy),
        calls.push(`load ${slot}`),
        {} as never
      ),
    } as unknown as ScenarioPanel;
    return { panel, calls, policies };
  }
  const upload = async () => ({ folder: 'heavy', files: 3, uploaded: 3, skipped: 0, bytes: 100, link: 'sysex' });
  const run = (steps: HeavyStep[]) => new HeavyLoad({ clock: fakeClock(), heap: batches() }).run(steps);

  it('creates, saves into the scratch slot, loads another project and back, saves, and restores the original', async () => {
    const { panel, calls } = fakePanel([0, 1], 1);
    const report = await run(steps(panel));
    expect(report.outcome).toBe('pass');
    expect(calls).toEqual(['create', `saveAs ${SCRATCH.slot}`, 'load 0', `load ${SCRATCH.slot}`, 'save', 'load 1']);
  });

  it('gives every flow a policy that lets only the scratch project (and the new project this run created) go', async () => {
    const { panel, policies } = fakePanel([0, 1], 1);
    await run(steps(panel));
    const policy = policies[0]!;
    expect(new Set(policies).size).toBe(1);
    expect(policy.discardIf({ slot: SCRATCH.slot, name: SCRATCH.name })).toBe(true);
    expect(policy.discardIf({ slot: 1, name: 'P2' })).toBe(false);
    // the scratch slot with another name is a foreign project
    expect(policy.discardIf({ slot: SCRATCH.slot, name: 'MINE' })).toBe(false);
    expect(policy.overwriteIf?.({ slot: SCRATCH.slot, name: SCRATCH.name })).toBe(true);
    expect(policy.overwriteIf?.({ slot: SCRATCH.slot, name: 'MINE' })).toBe(false);
    expect(policy.overwriteIf?.({ slot: 5, name: SCRATCH.name })).toBe(false);
  });

  it('lets a new project go only between CREATE NEW and SAVE AS of this run', async () => {
    const { panel } = fakePanel([0, 1], 1);
    const seen: Record<string, boolean> = {};
    for (const flow of ['createNew', 'saveAs', 'load'] as const) {
      const inner = panel[flow] as (...args: never[]) => Promise<unknown>;
      (panel as Record<string, unknown>)[flow] = async (...args: unknown[]) => {
        const o = args.at(-1) as { policy: ConfirmPolicy };
        seen[flow] ??= o.policy.discardIf({ slot: -1 });
        return inner(...(args as never[]));
      };
    }
    await run(steps(panel));
    expect(seen).toEqual({ createNew: false, saveAs: true, load: false });
  });

  it('stops before the upload when a foreign project sits in the scratch slot', async () => {
    const { panel, calls } = fakePanel([0, SCRATCH.slot], 0, undefined, { [SCRATCH.slot]: 'MINE' });
    let uploaded = false;
    const report = await run(
      steps(panel, { upload: async () => ((uploaded = true), await upload()), slotOverride: SCRATCH.slot }),
    );
    expect(report.stoppedAt).toBe('prepare: main screen, no late load');
    expect(report.steps[0]!.error).toMatch(/Slot 101 holds 'MINE', not the test's scratch project/);
    expect(uploaded).toBe(false);
    expect(calls).toEqual([]);
  });

  it('starts from the scratch project of an earlier run, overwrites it, and restores no project of the user', async () => {
    const { panel, calls } = fakePanel([0, SCRATCH.slot], SCRATCH.slot, undefined, { [SCRATCH.slot]: SCRATCH.name });
    const store = { read: () => ({ device: 'dev', ...SCRATCH }), write: () => undefined };
    const report = await run(steps(panel, { store }));
    expect(report.outcome).toBe('pass');
    expect(calls).toEqual(['create', `saveAs ${SCRATCH.slot}`, 'load 0', `load ${SCRATCH.slot}`, 'save']);
    expect(report.steps.at(-1)!.detail).toMatchObject({ skipped: expect.stringContaining('no project of the user') });
  });

  it('fails the save step when the device names the saved project differently', async () => {
    const { panel } = fakePanel([0, 1], 1);
    const snapshot = panel.snapshot;
    panel.snapshot = async () => {
      const state = await snapshot();
      return { ...state, slots: state.slots.map((e) => (e.slot === SCRATCH.slot ? { ...e, name: 'OTHER' } : e)) };
    };
    const report = await run(steps(panel));
    expect(report.stoppedAt).toBe('save as the scratch slot');
  });

  it('stops before the project flows when the upload fails, and after CREATE NEW when SAVE AS fails', async () => {
    const a = fakePanel([0, 1], 0);
    const failed = await run(
      steps(a.panel, {
        upload: async () => {
          throw new Error('upload: write failed');
        },
      }),
    );
    expect(failed.stoppedAt).toBe('upload samples');
    expect(a.calls).toEqual([]);
  });

  it('stops when SAVE AS fails after CREATE NEW', async () => {
    const b = fakePanel([0, 1], 0, 'saveAs');
    const saveFailed = await run(steps(b.panel));
    expect(saveFailed.stoppedAt).toBe('save as the scratch slot');
    expect(b.calls).toEqual(['create', `saveAs ${SCRATCH.slot}`]);
  });

  it('refuses a device with no saved project to load', async () => {
    const { panel, calls } = fakePanel([], -1);
    const report = await run(steps(panel));
    expect(report.stoppedAt).toBe('prepare: main screen, no late load');
    expect(calls).toEqual([]);
  });

  it('names the required modules the device lacks', () => {
    expect(missingModules([{ name: 'digikit/debug' }])).toEqual(['digikit/remote']);
    expect(missingModules([{ name: 'digikit/remote' }, { name: 'digikit/debug' }])).toEqual([]);
  });
});

describe('uploadHeavySet', () => {
  const spec: HeavySpec = { totalBytes: 1 << 20, minSeconds: 0.1, maxSeconds: 0.3, seed: 3 };

  function fakeBackend(pending: boolean, commitLeft = 0, same = new Set<string>()) {
    const puts: string[] = [];
    let commits = 0;
    const backend = {
      prepare: (name: string) => ({ name: name.replace(/\.wav$/, ''), stored: new Uint8Array(0) }),
      sizeOf: () => 10,
      list: async () => [{ name: heavyPlan(spec)[0]!.name, kind: 'file' as const, size: 1 }],
      sameOnDevice: (file: { name: string }) => same.has(file.name),
      mkdir: async () => {},
      put: async (
        _folder: string,
        file: { name: string },
        _p: unknown,
        opts?: { exists?: boolean; defer?: boolean },
      ) => {
        puts.push(`${file.name}${opts?.exists ? ' replace' : ''}${opts?.defer ? ' defer' : ''}`);
        return pending ? { pending: 1 } : undefined;
      },
      commit: async () => (commits++, commitLeft),
      bulkState: 'bulk' as const,
    };
    return { backend: backend as never, puts, commits: () => commits };
  }

  it('puts every file of the plan, commits once when the device held files, and reports the link', async () => {
    const { backend, puts, commits } = fakeBackend(true);
    const progress: number[] = [];
    const result = await uploadHeavySet({ backend, spec, folder: 'heavy', onFile: async (i) => void progress.push(i) });
    const plan = heavyPlan(spec);
    expect(puts).toHaveLength(plan.length);
    expect(puts[0]).toMatch(/replace defer/); // the name was on the device already
    expect(commits()).toBe(1);
    expect(progress.at(-1)).toBe(plan.length);
    expect(result).toEqual({
      folder: 'heavy',
      files: plan.length,
      uploaded: plan.length,
      skipped: 0,
      bytes: 10 * plan.length,
      link: 'bulk',
    });
  });

  it('skips the files the device holds identically, sends the missing and different ones, and counts both', async () => {
    const plan = heavyPlan(spec);
    const same = new Set(plan.slice(1).map((item) => item.name));
    const { backend, puts } = fakeBackend(false, 0, same);
    const progress: number[] = [];
    const result = await uploadHeavySet({ backend, spec, folder: 'heavy', onFile: async (i) => void progress.push(i) });
    expect(puts).toEqual([`${plan[0]!.name} replace defer`]);
    expect(result).toMatchObject({ files: plan.length, uploaded: 1, skipped: plan.length - 1, bytes: 10 });
    expect(progress).toHaveLength(plan.length);
  });

  it('sends every file when forced, and nothing when all are identical', async () => {
    const plan = heavyPlan(spec);
    const all = new Set(plan.map((item) => item.name));
    const forced = fakeBackend(false, 0, all);
    const f = await uploadHeavySet({ backend: forced.backend, spec, folder: 'heavy', force: true });
    expect(forced.puts).toHaveLength(plan.length);
    expect(f).toMatchObject({ uploaded: plan.length, skipped: 0 });
    const none = fakeBackend(true, 0, all);
    const n = await uploadHeavySet({ backend: none.backend, spec, folder: 'heavy' });
    expect(none.puts).toEqual([]);
    expect(none.commits()).toBe(0);
    expect(n).toMatchObject({ uploaded: 0, skipped: plan.length, bytes: 0 });
  });

  it('does not commit when no file was held, and fails when the device still holds files back', async () => {
    const none = fakeBackend(false);
    await uploadHeavySet({ backend: none.backend, spec, folder: 'heavy' });
    expect(none.commits()).toBe(0);
    const held = fakeBackend(true, 2);
    await expect(uploadHeavySet({ backend: held.backend, spec, folder: 'heavy' })).rejects.toThrow(/held back/);
  });
});
