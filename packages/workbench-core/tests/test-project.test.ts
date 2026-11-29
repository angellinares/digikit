import { describe, expect, it } from 'vitest';
import type { RuntimeEvent } from '@digi/dk-session';
import { ProjectPanel, SavedElsewhereError, slotOf } from '../src/audition/project-panel.ts';
import { parseSlotTable, type SlotEntry } from '../src/audition/project-state.ts';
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
