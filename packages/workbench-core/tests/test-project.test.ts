import { describe, expect, it } from 'vitest';
import type { RuntimeEvent } from '@digi/dk-session';
import { ProjectPanel, SavedElsewhereError, slotOf, type PanelKeys } from '../src/audition/project-panel.ts';
import { parseSlotTable, type ProjectState, type SlotEntry } from '../src/audition/project-state.ts';
import { flowModules, planProvision, projectCarrier, provision } from '../src/audition/provision.ts';
import type { TransferRow } from '../src/modules/dktransfer.ts';
import { memoryJournal, sameUnit, TestProject, type TestProjectPlan } from '../src/audition/test-project.ts';

const event = (kind: string, slot: number) => ({ kind, args: [slot >>> 0] }) as unknown as RuntimeEvent;
const named = (...slots: number[]): SlotEntry[] => slots.map((slot) => ({ slot, name: `P${slot + 1}` }));

/** A panel that stands in for the device: `current` and `slots` are what the device shows. */
function fakePanel(
  start: { current: number; slots: SlotEntry[] },
  overrides: {
    load?: () => Promise<RuntimeEvent>;
    createNew?: () => Promise<RuntimeEvent>;
    saveCurrent?: () => Promise<void>;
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
    saveCurrent: async () => {
      calls.push(`resave ${device.current}`);
      await overrides.saveCurrent?.();
      return { slot: device.current, name: device.slots.find((entry) => entry.slot === device.current)!.name };
    },
    saveAs: async (slot: number) => {
      calls.push(`save ${slot}`);
      const actual = overrides.savedIn ?? slot;
      device.slots.push({ slot: actual, name: 'NEW' });
      device.current = actual;
      if (actual !== slot) throw new SavedElsewhereError(actual, slot);
      return event('PROJECT_SAVED', slot);
    },
    load: async (slot: number, options?: { discardCreated?: boolean }) => {
      calls.push(`load ${slot}${options?.discardCreated ? ' discard' : ''}`);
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
  ask = false,
  overrides: Parameters<typeof fakePanel>[1] = {},
) {
  const fake = fakePanel(start, overrides);
  const journal = memoryJournal();
  const notices: (string | undefined)[] = [];
  const deps = {
    session: {
      remoteState: async () => ({ enabled: true }),
      modules: async () => [{ name: 'acme/carrier' }],
    },
    panel: fake.panel,
    journal,
    device: { id: 'dev-a', identity: 'fw/img', unit: 'unit-a' },
    onNotice: ask ? (notice: string | undefined) => void notices.push(notice) : undefined,
  };
  const test = new TestProject(deps as never, {
    module: 'acme/fx',
    testSlot: 5,
    keep: true,
    saveApproved: true,
    projectCarrier: 'acme/carrier',
    ...plan,
  });
  return { test, journal, calls: fake.calls, notices };
}

describe('TestProject', () => {
  it.each([
    ['an occupied test slot', {}, { current: 0, slots: named(0, 5) }, /Slot 6 already holds the project 'P6'/],
    [
      'a full slot table',
      { testSlot: undefined },
      { current: 0, slots: named(...Array.from({ length: 128 }, (_, i) => i)) },
      /No empty project slot on the device: delete or move a project first\./,
    ],
    ['a device with no saved project loaded', {}, { current: -1, slots: named(0) }, /no saved project loaded/],
    [
      'an unapproved save',
      { saveApproved: false },
      { current: 0, slots: named(0) },
      /Approve saving the current project/,
    ],
  ])('refuses %s before any key or journal entry', async (_name, plan, start, message) => {
    const { test, journal, calls } = project(plan, start);
    await expect(test.setup()).rejects.toThrow(message);
    await test.restore();
    expect(calls).toEqual([]);
    expect(await journal.read()).toBeUndefined();
    expect(test.report.restoration.outcome).toBe('skipped');
  });

  it('creates and saves the test project, then loads the original that the device had and clears the journal', async () => {
    const { test, journal, calls } = project({ testSlot: undefined }, { current: 1, slots: named(0, 1, 127) });
    let configured = false;
    await test.setup(async () => void (configured = true));
    expect(await journal.read()).toMatchObject({ stage: 'saved', originalSlot: 1, testSlot: 126, unit: 'unit-a' });
    await test.restore();
    expect(configured).toBe(true);
    // Clean state both ways: the current project is saved before CREATE NEW, the test project before the original is loaded.
    expect(calls).toEqual(['stop', 'resave 1', 'create', 'save 126', 'quiesce', 'resave 126', 'load 1']);
    expect(test.report.steps.map((step) => step.action)).toContain('project-save-current');
    expect(test.report.steps.map((step) => step.action)).toContain('project-save-test-again');
    expect(test.report.testName).toBe('NEW');
    expect(test.report.originalSlot).toBe(1);
    expect(await journal.read()).toBeUndefined();
    expect(test.report.restoration.outcome).toBe('pass');
  });

  it('by default keeps no test project: no SAVE AS and no slot, and the restore may discard the new project it created', async () => {
    const { test, journal, calls } = project({ keep: false });
    await test.setup();
    expect(await journal.read()).toMatchObject({ stage: 'created', originalSlot: 0, testSlot: -1 });
    await test.restore();
    expect(calls).toEqual(['stop', 'resave 0', 'create', 'quiesce', 'load 0 discard']);
    expect(test.report.testSlot).toBe(-1);
    expect(await journal.read()).toBeUndefined();
  });

  it('asks the user to load the original when the panel refuses, and clears the journal only after the device shows it', async () => {
    const { test, journal, calls, notices } = project({}, undefined, true, {
      load: async () => Promise.reject(new Error('Save before loading')),
    });
    await test.setup();
    await test.restore();
    expect(calls.slice(-4)).toEqual(['quiesce', 'resave 5', 'load 0', 'wait 0']);
    expect(notices[0]).toMatch(/Load project slot 1 'P1' on the device/);
    expect(notices.at(-1)).toBeUndefined();
    expect(await journal.read()).toBeUndefined();
  });

  it('keeps the journal and reports it when the original does not load again', async () => {
    const { test, journal } = project({}, undefined, undefined, {
      load: async () => Promise.reject(new Error('no PROJECT_LOADED')),
    });
    await test.setup();
    await test.restore();
    expect(test.report.restoration).toEqual({ outcome: 'fail', error: 'no PROJECT_LOADED' });
    expect(await journal.read()).toMatchObject({ originalSlot: 0 });
  });

  it('loads nothing when a failure came before the original left the device', async () => {
    // The device still has the original when the first key fails: nothing needs loading.
    const { test, journal, calls } = project({}, undefined, undefined, {
      createNew: () => Promise.reject(new Error('stuck')),
    });
    await expect(test.setup()).rejects.toThrow('stuck');
    await test.restore();
    expect(calls).toEqual(['stop', 'resave 0', 'create', 'quiesce']);
    expect(test.report.restoration.outcome).toBe('pass');
    expect(await journal.read()).toBeUndefined();
  });

  it('does not take the slot byte for the original after a late load of another project, and journals a test project saved elsewhere', async () => {
    const late = project({}, { current: 0, slots: named(0, 1) }, undefined, { late: 1, savedIn: 7 });
    await expect(late.test.setup()).rejects.toThrow(/saved in slot 8 instead of 6 — delete it/);
    expect(await late.journal.read()).toMatchObject({ testSlot: 7 });
    await late.test.restore();
    expect(late.test.report.testSlot).toBe(7);
    expect(late.calls.slice(-3)).toEqual(['quiesce', 'resave 7', 'load 0']);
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
function device(options: {
  slots: number[];
  current: number;
  confirmOnLoad?: boolean;
  dropEvents?: boolean;
  /** Where the PROJECT submenu's remembered cursor is. */
  menuItem?: number;
  /** The rows of SETTINGS (a patched device carries rows of its own) and the row it was left on. */
  settingsRows?: string[];
  settingsCursor?: number;
  /** NO on "Save before loading" over a saved project discards its changes and loads (the stock behaviour finding 168 describes). */
  noLoads?: boolean;
}) {
  const V = { main: 1, settings: 2, project: 3, list: 4, nameEditor: 5, confirm: 6, progress: 7, other: 8 };
  const keys = {
    FUNC: 19,
    SETTINGS: 11,
    YES: 12,
    NO: 13,
    UP: 14,
    DOWN: 15,
    STOP: 16,
    AMP: 17,
    FX: 18,
  } as PanelKeys;
  const settingsRows = options.settingsRows ?? ['PROJECT', 'SONG', 'PATTERN'];
  const stack = [V.main];
  const pressed: string[] = [];
  const queue: RuntimeEvent[] = [];
  const state = {
    current: options.current,
    slots: [...options.slots],
    item: options.menuItem ?? 0,
    settingsCursor: options.settingsCursor ?? 0,
    cursor: 0,
    mode: '',
    pending: undefined as number | undefined,
    stage: 1,
    dialog: '',
    overwrite: false,
  };
  let t = 0;
  const top = () => stack[stack.length - 1]!;
  const rows = () => state.slots.slice().sort((a, b) => a - b);
  const press = (code: number) => {
    const name = Object.keys(keys).find((key) => keys[key as keyof PanelKeys] === code)!;
    pressed.push(name);
    // Over a new project the first confirm is "Save before loading": YES opens SAVE AS, NO leads to "changes will be lost".
    if (top() === V.confirm && state.stage === 0 && (name === 'YES' || name === 'NO')) {
      if (name === 'NO') {
        state.dialog = 'ANY CHANGES WILL BE LOST. PROCEED WITH LOADING? Y/N';
        return void (state.stage = 1);
      }
      state.mode = 'save';
      stack.pop();
      return void stack.push(V.list);
    }
    if (name === 'YES' && top() === V.confirm && state.overwrite) {
      state.overwrite = false;
      stack.pop();
      return void stack.push(V.nameEditor);
    }
    const discards = options.noLoads && name === 'NO' && state.dialog.startsWith('SAVE') && state.stage === 1;
    if ((name === 'YES' || discards) && top() === V.confirm && state.pending !== undefined) {
      stack.length = 1;
      state.current = state.pending;
      return void queue.push(event('PROJECT_LOADED', state.current));
    }
    if (name === 'NO') return void (stack.length > 1 && stack.pop());
    if (name === 'SETTINGS' && top() === V.main) return void stack.push(V.settings);
    if (name === 'UP' || name === 'DOWN') {
      const step = name === 'UP' ? -1 : 1;
      if (top() === V.settings)
        state.settingsCursor = Math.min(settingsRows.length - 1, Math.max(0, state.settingsCursor + step));
      if (top() === V.project) state.item = Math.min(2, Math.max(0, state.item + step));
      if (top() === V.list) state.cursor = Math.max(0, state.cursor + step);
      return;
    }
    if (name !== 'YES') return;
    if (top() === V.settings)
      return void stack.push(settingsRows[state.settingsCursor] === 'PROJECT' ? V.project : V.other);
    if (top() === V.project) {
      state.mode = state.item === 0 ? 'load' : 'save';
      state.cursor = state.mode === 'load' ? Math.max(rows().indexOf(state.current), 0) : Math.max(state.current, 0);
      return void stack.push(V.list);
    }
    if (top() === V.confirm) return void stack.pop();
    if (top() === V.nameEditor) {
      if (!state.slots.includes(state.cursor)) state.slots.push(state.cursor);
      state.current = state.cursor;
      if (!options.dropEvents) queue.push(event('PROJECT_SAVED', state.cursor));
      return void stack.pop();
    }
    if (top() === V.list && state.mode === 'save') {
      if (state.slots.includes(state.cursor) && state.cursor !== state.current) {
        state.overwrite = true;
        state.dialog = 'OVERWRITE PROJECT? Y/N';
        return void stack.push(V.confirm);
      }
      return void stack.push(V.nameEditor);
    }
    if (top() === V.list && options.confirmOnLoad) {
      state.pending = state.cursor < rows().length ? rows()[state.cursor]! : -1;
      state.stage = state.current < 0 ? 0 : 1;
      state.dialog =
        state.current < 0
          ? "SAVE 'NEW PROJECT' BEFORE LOADING? Y/N"
          : `SAVE 'P${state.current + 1}' BEFORE LOADING? Y/N`;
      return void stack.push(V.confirm);
    }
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
    menu: {
      read: async () =>
        top() === V.settings
          ? { view: V.settings, labels: settingsRows, selected: state.settingsCursor }
          : { view: top(), labels: [undefined, undefined, undefined], selected: state.item },
    },
    projectMenuItems: 3,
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
      listKind: async () => (state.mode === 'save' ? 'saveAs' : 'load'),
      confirmText: async () => state.dialog,
      close: async () => {},
    } satisfies ProjectState,
  });
  return { panel, pressed, state };
}

describe('ProjectPanel', () => {
  it('loads a slot by the row that the slot table gives, and checks the loaded slot', async () => {
    const d = device({ slots: [0, 3, 7], current: 7, menuItem: 2 });
    const loaded = await d.panel.load(3);
    expect(slotOf(loaded)).toBe(3);
    // The submenu's cursor was left on its last item: two UP presses (each checked against the read cursor) reach LOAD PROJECT, and the list opens on slot 7's row (2), so one more UP reaches slot 3's row.
    expect(d.state.mode).toBe('load');
    expect(d.pressed.filter((key) => key === 'UP')).toHaveLength(3);
    expect(d.pressed.filter((key) => key === 'DOWN')).toHaveLength(0);
    expect(d.state.current).toBe(3);
  });

  it('finds PROJECT by its label below an inserted row and with the cursor left elsewhere', async () => {
    const d = device({ slots: [0, 3], current: 0, settingsRows: ['DIGIKIT', 'SONG', 'PROJECT'], settingsCursor: 1 });
    expect(slotOf(await d.panel.load(3))).toBe(3);
    // SETTINGS opened on SONG: one DOWN to PROJECT, never a YES on the DIGIKIT row.
    expect(d.pressed.slice(0, 4)).toEqual(['SETTINGS', 'DOWN', 'YES', 'YES']);
  });

  it('presses no YES in SETTINGS when no row is labelled PROJECT', async () => {
    const d = device({ slots: [0], current: 0, settingsRows: ['DIGIKIT', 'SONG'] });
    await expect(d.panel.load(0)).rejects.toThrow(
      /SETTINGS: no row is labelled "PROJECT"; the menu shows \[>DIGIKIT, SONG\]/,
    );
    expect(d.pressed).toEqual(['SETTINGS']);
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
    await expect(d.panel.saveAs(4)).rejects.toThrow(/already holds the project 'P5'/);
    expect(d.pressed).toEqual([]);
  });

  it('presses nothing when a confirm dialog opens on a load, and names the operation', async () => {
    const d = device({ slots: [0, 3], current: 0, confirmOnLoad: true });
    await expect(d.panel.load(3)).rejects.toThrow(
      /The device is asking: LOAD PROJECT slot 4 'P4'.* it reads "SAVE 'P1' BEFORE LOADING\? Y\/N" — resolve it on the device/,
    );
    expect(d.pressed.at(-1)).toBe('YES');
    expect(d.state.current).toBe(0);
    await expect(d.panel.toMain()).rejects.toThrow(/The device is asking/);
    expect(d.pressed.at(-1)).toBe('YES');
  });

  it('answers the changes-will-be-lost confirm YES only for the discarded new project (slot byte -1)', async () => {
    const created = device({ slots: [0], current: -1, confirmOnLoad: true });
    expect(slotOf(await created.panel.load(0, { discardCreated: true }))).toBe(0);
    // "Save before loading" is answered NO, "changes will be lost" YES.
    expect(created.pressed.slice(-3)).toEqual(['YES', 'NO', 'YES']);
    const saved = device({ slots: [0, 3], current: 3, confirmOnLoad: true });
    await expect(saved.panel.load(0, { discardCreated: true })).rejects.toThrow(/The device is asking.*SAVE 'P4'/);
    expect(saved.pressed.at(-1)).toBe('YES');
  });

  describe('with a confirm policy', () => {
    // the scratch project of these tests is slot 3 ('P4')
    const scratch = {
      discardIf: (project: { slot: number; name?: string }) => project.slot === 3 && project.name === 'P4',
      overwriteIf: (entry: { slot: number; name: string }) => entry.slot === 3 && entry.name === 'P4',
    };

    it('answers NO to "save before loading" over the scratch project, and the load completes', async () => {
      const d = device({ slots: [0, 3], current: 3, confirmOnLoad: true, noLoads: true });
      expect(slotOf(await d.panel.load(0, { policy: scratch }))).toBe(0);
      expect(d.pressed.slice(-2)).toEqual(['YES', 'NO']);
      expect(d.state.current).toBe(0);
    });

    it('stops with no NO pressed when the current project is not the scratch project', async () => {
      const d = device({ slots: [0, 3], current: 0, confirmOnLoad: true, noLoads: true });
      await expect(d.panel.load(3, { policy: scratch })).rejects.toThrow(/The device is asking.*SAVE 'P1'/);
      expect(d.pressed).not.toContain('NO');
      expect(d.state.current).toBe(0);
    });

    it('does not discard a new project by policy alone, only when the policy says so', async () => {
      const d = device({ slots: [0], current: -1, confirmOnLoad: true });
      await expect(d.panel.load(0, { policy: scratch })).rejects.toThrow(/The device is asking/);
      expect(d.pressed).not.toContain('NO');
    });

    it('resolves a dialog that is already open at the start (resume) only over the scratch project', async () => {
      const mine = device({ slots: [0, 3], current: 3, confirmOnLoad: true, noLoads: true });
      await expect(mine.panel.load(0)).rejects.toThrow(/The device is asking/);
      await expect(mine.panel.toMain()).rejects.toThrow(/The device is asking/);
      expect(await mine.panel.quiesce(scratch)).toBe(0);
      expect(mine.pressed.at(-1)).toBe('NO');
      const foreign = device({ slots: [0, 3], current: 0, confirmOnLoad: true, noLoads: true });
      await expect(foreign.panel.load(3)).rejects.toThrow(/The device is asking/);
      const before = foreign.pressed.length;
      await expect(foreign.panel.quiesce(scratch)).rejects.toThrow(/The device is asking/);
      expect(foreign.pressed).toHaveLength(before);
    });

    it('overwrites an occupied slot in SAVE AS only when the policy owns its project', async () => {
      const foreign = device({ slots: [0, 4], current: 0 });
      await expect(foreign.panel.saveAs(4, { policy: scratch })).rejects.toThrow(/already holds the project 'P5'/);
      expect(foreign.pressed).toEqual([]);
      const own = device({ slots: [0, 3], current: 0 });
      expect(slotOf(await own.panel.saveAs(3, { policy: scratch }))).toBe(3);
      // slot 3's row, the overwrite confirm, the name editor: three YES in a row, then NO back to the main screen
      expect(own.pressed.join(' ')).toMatch(/YES YES YES (NO ?)+$/);
      expect(own.state.slots.filter((slot) => slot === 3)).toHaveLength(1);
    });
  });

  it('stops without a further YES when the save event never comes', async () => {
    const d = device({ slots: [0], current: 0, dropEvents: true });
    await expect(d.panel.saveAs(2)).rejects.toThrow(/no PROJECT_SAVED/);
    expect(d.pressed.filter((key) => key === 'YES')).toHaveLength(4);
  });
});

describe('provisioning', () => {
  const row = (id: string, on_card: TransferRow['on_card'], loaded: boolean) =>
    ({ id, path: `modules/${id}.dkm`, on_card, loaded }) as TransferRow;

  it('finds the module that brings in the project service in the library, a Tools module with the least id first', () => {
    const needs = [{ stem: 'project' }] as TransferRow['services'];
    const mod = (id: string, group: TransferRow['group'], services?: TransferRow['services']) =>
      ({ id, group, services }) as TransferRow;
    const rows = [
      mod('acme/zeta', 'Tools', needs),
      mod('acme/alpha', 'Effects', needs),
      mod('acme/beta', 'Tools', needs),
      mod('acme/other', 'Tools', [{ stem: 'lfo' }] as TransferRow['services']),
    ];
    expect(projectCarrier(rows)).toEqual({ ok: true, id: 'acme/beta' });
    expect(flowModules(rows)).toMatchObject({ ok: true, ids: ['digikit/debug', 'digikit/remote', 'acme/beta'] });
    expect(projectCarrier(rows.slice(3))).toEqual({
      ok: false,
      error: 'No module in the library brings in the project service.',
    });
  });

  it('asks for what is missing, differs or is not loaded, installs it and verifies after the restart; refuses a module the library lacks', async () => {
    const ids = ['digikit/debug', 'digikit/remote', 'acme/fx'];
    expect(planProvision([row('digikit/debug', 'yes', true)], ids)).toEqual({
      ok: false,
      error: 'The library has no digikit/remote. Build it, then try again.',
    });
    let rows = [
      row('digikit/debug', 'no', false),
      row('digikit/remote', 'other version', true),
      row('acme/fx', 'yes', false),
    ];
    const plan = planProvision(rows, ids);
    expect(plan).toMatchObject({
      ok: true,
      needed: [{ why: 'not on device' }, { why: 'differs' }, { why: 'not loaded' }],
    });
    const calls: string[] = [];
    await provision(
      {
        rows: async () => rows,
        install: async (list) => (calls.push(`install ${list}`), { refused: [] }),
        addToBootSelection: async (paths) => {
          calls.push(`boot ${paths.length}`);
          rows = ids.map((id) => row(id, 'yes', true));
          return { selection: paths, loaded: [], failed: [] };
        },
      },
      ids,
      plan.ok ? plan.needed : [],
    );
    expect(calls).toEqual(['install digikit/debug,digikit/remote', 'boot 3']);
  });
});
