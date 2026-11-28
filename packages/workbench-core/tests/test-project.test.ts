import { describe, expect, it } from 'vitest';
import type { RuntimeEvent } from '@digi/dk-session';
import { ProjectPanel, SavedElsewhereError, slotOf, type PanelKeys } from '../src/audition/project-panel.ts';
import { parseSlotTable, type ProjectState, type SlotEntry } from '../src/audition/project-state.ts';
import { memoryJournal, sameUnit, TestProject, type TestProjectPlan } from '../src/audition/test-project.ts';

const event = (kind: string, slot: number) => ({ kind, args: [slot >>> 0] }) as unknown as RuntimeEvent;
const named = (...slots: number[]): SlotEntry[] => slots.map((slot) => ({ slot, name: `P${slot + 1}` }));

/** A panel that stands in for the device: `current` and `slots` are what the device shows. */
function fakePanel(
  start: { current: number; slots: SlotEntry[] },
  overrides: {
    load?: () => Promise<RuntimeEvent>;
    createNew?: () => Promise<RuntimeEvent>;
    late?: number;
    savedIn?: number;
  } = {},
) {
  const calls: string[] = [];
  const device = { current: start.current, slots: [...start.slots] };
  const panel = {
    snapshot: async () => ({ current: device.current, slots: [...device.slots] }),
    quiesce: async () => (calls.push('quiesce'), overrides.late),
    ensureStopped: async () => void calls.push('stop'),
    createNew: async () => {
      calls.push('create');
      const result = await (overrides.createNew?.() ?? Promise.resolve(event('PROJECT_LOADED', -1)));
      device.current = -1;
      return result;
    },
    saveAs: async (slot: number) => {
      calls.push(`save ${slot}`);
      const actual = overrides.savedIn ?? slot;
      device.slots.push({ slot: actual, name: 'NEW' });
      device.current = actual;
      if (actual !== slot) throw new SavedElsewhereError(actual, slot);
      return event('PROJECT_SAVED', slot);
    },
    load: async (slot: number) => {
      calls.push(`load ${slot}`);
      const result = await (overrides.load?.() ?? Promise.resolve(event('PROJECT_LOADED', slot)));
      device.current = slot;
      return result;
    },
    waitForLoad: async (slot: number) => {
      calls.push(`wait ${slot}`);
      device.current = slot;
      return event('PROJECT_LOADED', slot);
    },
  };
  return { panel: panel as unknown as ProjectPanel, calls };
}

function project(
  plan: Partial<TestProjectPlan> = {},
  start = { current: 0, slots: named(0, 1) },
  restore: 'panel' | 'user' = 'panel',
  overrides: Parameters<typeof fakePanel>[1] = {},
) {
  const fake = fakePanel(start, overrides);
  const journal = memoryJournal();
  const notices: (string | undefined)[] = [];
  const deps = {
    session: {
      remoteState: async () => ({ enabled: true }),
      modules: async () => [{ name: 'digikit/project-manager' }],
    },
    panel: fake.panel,
    journal,
    device: { id: 'dev-a', identity: 'fw/img', unit: 'unit-a' },
    restore,
    onNotice: (notice: string | undefined) => void notices.push(notice),
  };
  const test = new TestProject(deps as never, { module: 'acme/fx', testSlot: 5, unsavedConfirmed: true, ...plan });
  return { test, journal, calls: fake.calls, notices };
}

describe('TestProject', () => {
  it.each([
    ['an occupied test slot', {}, { current: 0, slots: named(0, 5) }, /Slot 6 already holds the project P6/],
    ['a device with no saved project loaded', {}, { current: -1, slots: named(0) }, /no saved project loaded/],
    ['unsaved work', { unsavedConfirmed: false }, { current: 0, slots: named(0) }, /Save the current project/],
  ])('refuses %s before any key or journal entry', async (_name, plan, start, message) => {
    const { test, journal, calls } = project(plan, start);
    await expect(test.setup()).rejects.toThrow(message);
    await test.restore();
    expect(calls).toEqual([]);
    expect(await journal.read()).toBeUndefined();
    expect(test.report.restoration.outcome).toBe('skipped');
  });

  it('creates and saves the test project, then loads the original that the device had and clears the journal', async () => {
    const { test, journal, calls } = project({}, { current: 1, slots: named(0, 1) });
    let configured = false;
    await test.setup(async () => void (configured = true));
    expect(await journal.read()).toMatchObject({ stage: 'saved', originalSlot: 1, testSlot: 5, unit: 'unit-a' });
    await test.restore();
    expect(configured).toBe(true);
    expect(calls).toEqual(['stop', 'create', 'save 5', 'quiesce', 'load 1']);
    expect(test.report.testName).toBe('NEW');
    expect(test.report.originalSlot).toBe(1);
    expect(await journal.read()).toBeUndefined();
    expect(test.report.restoration.outcome).toBe('pass');
  });

  it('asks the user to load the original and clears the journal only after the device shows it', async () => {
    const { test, journal, calls, notices } = project({}, undefined, 'user');
    await test.setup();
    await test.restore();
    expect(calls.slice(-2)).toEqual(['quiesce', 'wait 0']);
    expect(notices[0]).toMatch(/Load project 1 on the device/);
    expect(notices.at(-1)).toBeUndefined();
    expect(await journal.read()).toBeUndefined();
  });

  it('keeps the journal and reports it when the original does not load again', async () => {
    const { test, journal } = project({}, undefined, 'panel', {
      load: async () => Promise.reject(new Error('no PROJECT_LOADED')),
    });
    await test.setup();
    await test.restore();
    expect(test.report.restoration).toEqual({ outcome: 'fail', error: 'no PROJECT_LOADED' });
    expect(await journal.read()).toMatchObject({ originalSlot: 0 });
  });

  it('loads nothing when a failure came before the original left the device', async () => {
    // The device still has the original when the first key fails: nothing needs loading.
    const { test, journal, calls } = project({}, undefined, 'panel', {
      createNew: () => Promise.reject(new Error('stuck')),
    });
    await expect(test.setup()).rejects.toThrow('stuck');
    await test.restore();
    expect(calls).toEqual(['stop', 'create', 'quiesce']);
    expect(test.report.restoration.outcome).toBe('pass');
    expect(await journal.read()).toBeUndefined();
  });

  it('does not take the slot byte for the original after a late load of another project, and journals a test project saved elsewhere', async () => {
    const late = project({}, { current: 0, slots: named(0, 1) }, 'panel', { late: 1, savedIn: 7 });
    await expect(late.test.setup()).rejects.toThrow(/saved in slot 8 instead of 6 — delete it/);
    expect(await late.journal.read()).toMatchObject({ testSlot: 7 });
    await late.test.restore();
    expect(late.test.report.testSlot).toBe(7);
    expect(late.calls.slice(-2)).toEqual(['quiesce', 'load 0']);
  });

  it('knows another unit by its image, its card or its saved projects', () => {
    const record = { unit: 'unit-a', testSlot: 5, slots: named(0, 1) };
    expect(sameUnit(record, 'unit-a', named(0, 1, 5, 9))).toBe(true);
    expect(sameUnit(record, 'unit-b', named(0, 1))).toBe(false);
    expect(sameUnit(record, 'unit-a', [{ slot: 0, name: 'OTHER' }, ...named(1)])).toBe(false);
    expect(sameUnit(record, 'unit-a', named(0))).toBe(false);
  });
});

describe('slot table and events', () => {
  it('reads the occupied entries with their names', () => {
    const table = { offset: 0, count: 3, stride: 12, nameOffset: 4, nameLength: 8 };
    const bytes = new Uint8Array(36);
    bytes[0] = 1;
    bytes.set(new TextEncoder().encode('ALPHA'), 4);
    bytes[24] = 1;
    bytes.set(new TextEncoder().encode('OMEGA'), 28);
    expect(parseSlotTable(bytes, table)).toEqual([
      { slot: 0, name: 'ALPHA' },
      { slot: 2, name: 'OMEGA' },
    ]);
  });

  it('does not read an event without a slot as slot 0', () => {
    expect(() => slotOf({ kind: 'PROJECT_LOADED', args: [] } as unknown as RuntimeEvent)).toThrow(/no slot/);
    expect(() => slotOf({ kind: 'PROJECT_LOADED', args: [Number.NaN] } as unknown as RuntimeEvent)).toThrow(/no slot/);
    expect(slotOf(event('PROJECT_LOADED', -1))).toBe(-1);
  });
});

/** A device model of the project menus: a view stack that the keys move, a slot table and the runtime events. */
function device(options: { slots: number[]; current: number; confirmOnLoad?: boolean; dropEvents?: boolean }) {
  const V = { main: 1, settings: 2, project: 3, list: 4, nameEditor: 5, confirm: 6, progress: 7 };
  const keys = { SETTINGS: 11, YES: 12, NO: 13, UP: 14, DOWN: 15, STOP: 16, AMP: 17, FX: 18 } as PanelKeys;
  const stack = [V.main];
  const pressed: string[] = [];
  const queue: RuntimeEvent[] = [];
  const state = { current: options.current, slots: [...options.slots], item: 0, cursor: 0, mode: '' };
  let t = 0;
  const top = () => stack[stack.length - 1]!;
  const rows = () => state.slots.slice().sort((a, b) => a - b);
  const press = (code: number) => {
    const name = Object.keys(keys).find((key) => keys[key as keyof PanelKeys] === code)!;
    pressed.push(name);
    if (name === 'NO') return void (stack.length > 1 && stack.pop());
    if (name === 'SETTINGS' && top() === V.main) return void stack.push(V.settings);
    if (name === 'UP' || name === 'DOWN') {
      const step = name === 'UP' ? -1 : 1;
      if (top() === V.project) state.item = Math.max(0, state.item + step);
      if (top() === V.list) state.cursor = Math.max(0, state.cursor + step);
      return;
    }
    if (name !== 'YES') return;
    if (top() === V.settings) return void ((state.item = 0), stack.push(V.project));
    if (top() === V.project) {
      state.mode = state.item === 0 ? 'load' : 'save';
      state.cursor = state.mode === 'load' ? Math.max(rows().indexOf(state.current), 0) : Math.max(state.current, 0);
      return void stack.push(V.list);
    }
    if (top() === V.confirm) return void stack.pop();
    if (top() === V.nameEditor) {
      state.slots.push(state.cursor);
      state.current = state.cursor;
      if (!options.dropEvents) queue.push(event('PROJECT_SAVED', state.cursor));
      return void stack.pop();
    }
    if (top() === V.list && state.mode === 'save') return void stack.push(V.nameEditor);
    if (top() === V.list && options.confirmOnLoad) return void stack.push(V.confirm);
    if (top() === V.list) {
      state.current = state.cursor < rows().length ? rows()[state.cursor]! : -1;
      queue.push(event('PROJECT_LOADED', state.current));
    }
  };
  const panel = new ProjectPanel({
    keys,
    views: {
      main: V.main,
      settings: V.settings,
      project: V.project,
      list: V.list,
      nameEditor: V.nameEditor,
      confirm: V.confirm,
      progress: [V.progress],
    },
    session: { remoteKey: async (code: number, down: boolean) => void (down && press(code)) },
    clock: { now: async () => t, pause: async (ms) => void (t += ms) },
    events: {
      until: async () => Promise.reject(new Error('unused')),
      tryUntil: async (kind, match, opts) => {
        while (queue.length) {
          const next = queue.shift()!;
          if (next.kind === kind && (match?.(next) ?? true)) return next;
        }
        t += opts?.withinMs ?? 0;
        return null;
      },
    },
    state: {
      transportStopped: async () => true,
      currentSlot: async () => state.current,
      occupied: async () => rows().map((slot) => ({ slot, name: `P${slot + 1}` })),
      topView: async () => top(),
      close: async () => {},
    } satisfies ProjectState,
  });
  return { panel, pressed, state };
}

describe('ProjectPanel', () => {
  it('loads a slot by the row that the slot table gives, and checks the loaded slot', async () => {
    const d = device({ slots: [0, 3, 7], current: 7 });
    const loaded = await d.panel.load(3);
    expect(slotOf(loaded)).toBe(3);
    // The list opens on slot 7's row (2); one UP reaches slot 3's row.
    expect(d.pressed.filter((key) => key === 'UP')).toHaveLength(3);
    expect(d.pressed.filter((key) => key === 'DOWN')).toHaveLength(0);
    expect(d.state.current).toBe(3);
  });

  it('creates a new project on the row after the occupied slots', async () => {
    const d = device({ slots: [0, 3], current: 0 });
    expect(slotOf(await d.panel.createNew())).toBe(-1);
    expect(d.pressed.filter((key) => key === 'DOWN')).toHaveLength(2);
  });

  it('saves in a free slot through the name editor', async () => {
    const d = device({ slots: [0], current: 0 });
    expect(slotOf(await d.panel.saveAs(4))).toBe(4);
    expect(d.state.slots).toContain(4);
  });

  it('refuses to save over an occupied slot before any key', async () => {
    const d = device({ slots: [0, 4], current: 0 });
    await expect(d.panel.saveAs(4)).rejects.toThrow(/already holds the project P5/);
    expect(d.pressed).toEqual([]);
  });

  it('answers an unexpected confirm dialog with NO and fails', async () => {
    const d = device({ slots: [0, 3], current: 0, confirmOnLoad: true });
    await expect(d.panel.load(3)).rejects.toThrow(/confirmation .* answered NO/);
    expect(d.pressed.at(-1)).toBe('NO');
    expect(d.state.current).toBe(0);
  });

  it('stops without a further YES when the save event never comes', async () => {
    const d = device({ slots: [0], current: 0, dropEvents: true });
    await expect(d.panel.saveAs(2)).rejects.toThrow(/no PROJECT_SAVED/);
    expect(d.pressed.filter((key) => key === 'YES')).toHaveLength(4);
  });
});
