import { describe, expect, it } from 'vitest';
import { PollTimeout, type Clock, type HeapSample, type RuntimeEvent } from '@digi/dk-session';
import { drainHeap, HeapWatch } from '../src/audition/heavy-heap.ts';
import { HeavyLoad, type HeavyStep } from '../src/audition/heavy-load.ts';
import { heavySteps, highestFreeSlot, missingModules, type ScenarioPanel } from '../src/audition/heavy-scenario.ts';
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
  /** A panel that records the flows and shows a slot table. */
  function fakePanel(slots: number[], current: number, failOn?: string) {
    const calls: string[] = [];
    const table = slots.map((slot) => ({ slot, name: `P${slot + 1}` }));
    const flow = (name: string) => async () => {
      calls.push(name);
      if (failOn === name.split(' ')[0]) throw new Error(`${name} failed`);
    };
    const panel = {
      quiesce: async () => undefined,
      snapshot: async () => ({ current, slots: table }),
      createNew: flow('create'),
      saveAs: async (slot: number) => {
        await flow(`saveAs ${slot}`)();
        return {} as never;
      },
      saveCurrent: async () => (calls.push('save'), { slot: 127, name: 'NEW' }),
      load: async (slot: number) => (calls.push(`load ${slot}`), {} as never),
    } as unknown as ScenarioPanel;
    return { panel, calls };
  }
  const upload = async () => ({ folder: 'heavy', files: 3, bytes: 100, link: 'sysex' });

  it('creates, saves into the highest free slot, loads another project and back, saves, and restores the original', async () => {
    const { panel, calls } = fakePanel([0, 1, 127], 1);
    const steps = heavySteps({ panel, upload, uploadBytes: 100 });
    const report = await new HeavyLoad({ clock: fakeClock(), heap: batches() }).run(steps);
    expect(report.outcome).toBe('pass');
    // the saved project sits in slot 126 (0-based): 127 is taken
    expect(calls).toEqual(['create', 'saveAs 126', 'load 0', 'load 126', 'save', 'load 1']);
  });

  it('stops before the project flows when the upload fails, and after CREATE NEW when SAVE AS fails', async () => {
    const a = fakePanel([0], 0);
    const failed = await new HeavyLoad({ clock: fakeClock(), heap: batches() }).run(
      heavySteps({
        panel: a.panel,
        upload: async () => {
          throw new Error('upload: write failed');
        },
        uploadBytes: 1,
      }),
    );
    expect(failed.stoppedAt).toBe('upload samples');
    expect(a.calls).toEqual([]);
    const b = fakePanel([0], 0, 'saveAs');
    const saveFailed = await new HeavyLoad({ clock: fakeClock(), heap: batches() }).run(
      heavySteps({ panel: b.panel, upload, uploadBytes: 1 }),
    );
    expect(saveFailed.stoppedAt).toBe('save as free slot');
    expect(b.calls).toEqual(['create', 'saveAs 127']);
  });

  it('refuses a device with no saved project to load', async () => {
    const { panel, calls } = fakePanel([], -1);
    const report = await new HeavyLoad({ clock: fakeClock(), heap: batches() }).run(
      heavySteps({ panel, upload, uploadBytes: 1 }),
    );
    expect(report.stoppedAt).toBe('prepare: main screen, no late load');
    expect(calls).toEqual([]);
  });

  it('names the required modules the device lacks', () => {
    expect(missingModules([{ name: 'digikit/debug' }])).toEqual(['digikit/remote']);
    expect(missingModules([{ name: 'digikit/remote' }, { name: 'digikit/debug' }])).toEqual([]);
  });

  it('finds the highest free slot', () => {
    expect(highestFreeSlot([{ slot: 127 }, { slot: 126 }])).toBe(125);
    expect(highestFreeSlot(Array.from({ length: 128 }, (_, slot) => ({ slot })))).toBeUndefined();
  });
});

describe('uploadHeavySet', () => {
  const spec: HeavySpec = { totalBytes: 1 << 20, minSeconds: 0.1, maxSeconds: 0.3, seed: 3 };

  function fakeBackend(pending: boolean, commitLeft = 0) {
    const puts: string[] = [];
    let commits = 0;
    const backend = {
      prepare: (name: string) => ({ name: name.replace(/\.wav$/, ''), stored: new Uint8Array(0) }),
      sizeOf: () => 10,
      list: async () => [{ name: heavyPlan(spec)[0]!.name, kind: 'file' as const, size: 1 }],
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
    expect(result).toEqual({ folder: 'heavy', files: plan.length, bytes: 10 * plan.length, link: 'bulk' });
  });

  it('does not commit when no file was held, and fails when the device still holds files back', async () => {
    const none = fakeBackend(false);
    await uploadHeavySet({ backend: none.backend, spec, folder: 'heavy' });
    expect(none.commits()).toBe(0);
    const held = fakeBackend(true, 2);
    await expect(uploadHeavySet({ backend: held.backend, spec, folder: 'heavy' })).rejects.toThrow(/held back/);
  });
});
