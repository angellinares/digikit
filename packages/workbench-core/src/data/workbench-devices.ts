// The device facts that only Workbench host code reads, kept out of `devices/*.toml` and `@digi/devices`: every device test keys on
// those, and none of them uses these facts. `data/device-facts/project-flow.toml` and `stimulus.toml` carry the project flow and
// the stimulus controllers; `[input.keys]` and `[fx] send_indices` stay in the device files and are read here for the same callers.
import type { DeviceRecord, MidiParam, Registry } from '@digi/devices';
import { parse as parseToml } from 'smol-toml';

/** The Menu object, as offsets: the Menu sits `viewOffset` bytes before the observer's object (the View sub-object). */
export interface MenuLayout {
  viewOffset: number;
  /** Menu offsets of the `begin` and `end` pointers of the item vector (8-byte `shared_ptr<MenuItem>` entries) and of the signed selected row. */
  itemsBegin: number;
  itemsEnd: number;
  selected: number;
  entrySize: number;
  /** MenuItem offset of the label `std::function`, whose data word points at a block that holds the label's string pointer. */
  itemLabel: number;
  /** MenuItem offset of the row's id (a signed word): the slot index in a project list, -1 on its CREATE NEW row. */
  itemId: number;
}

/** The firmware state that a USB host reads to drive and check the stock project menus (finding 168). */
export interface ProjectFlowFacts {
  /** Two u32 words: both 0 when the transport is stopped. */
  transportWords: readonly number[];
  /** The address of the signed byte that holds the current project's slot (-1: none). */
  currentSlotByte: number;
  /** The address of the u32 that holds the address of the filesystem object. */
  mmcfsPointer: number;
  /** The slot table inside the filesystem object: byte 0 of an entry is the occupied flag. */
  slotTable: { offset: number; count: number; stride: number; nameOffset: number; nameLength: number };
  /** Items of the PROJECT submenu; it remembers its cursor and does not wrap, so this many UP presses reach the first item. */
  projectMenuItems: number;
  /** Offsets in a ConfirmWindow object of its two line strings (each member is a pointer to the characters; length at pointer - 0xc). */
  confirmText: { line1: number; line2: number };
  /** Offsets in a PopupWindow object of its line vector: u32 begin and end pointers, one COW string pointer (4 bytes) per line. */
  popupText: { linesBegin: number; linesEnd: number };
  /**
   * The kind byte of a project list view, at `offset` from the observer's object address: `load` (occupied slots only) or `saveAs` (all slots).
   * MANAGE PROJECTS is the same class with the SAVE AS kind byte; it is told apart by the callback word at `callbackOffset` (0: no callback, MANAGE).
   */
  listKind: { offset: number; load: number; saveAs: number; callbackOffset: number };
  /** Where a Menu (the base of SETTINGS, the PROJECT submenu and every vertical menu) keeps its rows and its selected row. */
  menu: MenuLayout;
  /** The class word of each top view of the project menus. */
  views: {
    /** MainScreenView. */
    main: number;
    /** HelpBubbleView: the bubble over the main screen counts as the main screen. */
    helpBubble: number;
    /** PopupWindow: the result popups (LOAD OK, SAVE ERROR, WRITE PROTECTED, ...). A key closes them; they are no progress view. */
    popup: number;
    settings: number;
    project: number;
    list: number;
    nameEditor: number;
    confirm: number;
    /** ProgressWindow (WAIT, LOADING, INITIALIZING PROJECT, SAVING): left on its own when the job ends. */
    progress: readonly number[];
  };
}

export interface WorkbenchFacts {
  /** `project-flow.toml`: where the stock project flow state lives, by firmware version. */
  projectFlow?: Readonly<Record<string, ProjectFlowFacts>>;
  /** `[input.keys]` of the device file: the panel key code of each logical key name (`YES`, `SETTINGS`, ...). */
  inputKeys?: Readonly<Record<string, number>>;
  /** `[fx] send_indices` of the device file: Track Sound indices reserved for sends by the FX adapter. */
  fxSendWords?: readonly number[];
}
export type WorkbenchRecord = DeviceRecord & WorkbenchFacts;
export interface WorkbenchRegistry extends Omit<Registry, 'devices' | 'get'> {
  readonly devices: readonly WorkbenchRecord[];
  get(id: string): WorkbenchRecord;
}

/** The texts a workbench registry is built from: the device files (name to text), `project-flow.toml` and `stimulus.toml`. */
export interface WorkbenchSources {
  devices: Readonly<Record<string, string>>;
  projectFlow: string;
  stimulus: string;
}

type Table = Record<string, unknown>;
const isTable = (v: unknown): v is Table => typeof v === 'object' && v !== null && !Array.isArray(v);
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);
const isAddress = (v: unknown): v is number => isInt(v) && v >= 0 && v <= 0xffffffff;

function need<T>(where: string, what: string, v: unknown, ok: (v: unknown) => v is T): T {
  if (!ok(v)) throw new Error(`${where}: ${what} is missing or has the wrong type`);
  return v;
}

function inputKeys(file: string, v: unknown): Record<string, number> | undefined {
  const keys = isTable(v) ? v.keys : undefined;
  if (keys === undefined) return undefined;
  const raw = need(file, '[input.keys]', keys, isTable);
  const out: Record<string, number> = {};
  for (const [name, code] of Object.entries(raw)) {
    if (!isInt(code) || code < 0 || code > 255)
      throw new Error(`devices/${file}: [input.keys] ${name} must be a panel code from 0 to 255`);
    out[name] = code;
  }
  return out;
}

function fxSendWords(file: string, v: unknown): number[] | undefined {
  const words = isTable(v) ? v.send_indices : undefined;
  if (words === undefined) return undefined;
  if (!Array.isArray(words) || words.some((word) => !isInt(word) || word < 0 || word > 255))
    throw new Error(`devices/${file}: [fx] send_indices must be Sound indices from 0 to 255`);
  return words as number[];
}

function projectFlow(
  id: string,
  v: unknown,
  firmware: DeviceRecord['firmware'],
): Record<string, ProjectFlowFacts> | undefined {
  if (v === undefined) return undefined;
  const file = 'project-flow.toml';
  const byVersion = need(file, `[${id}]`, v, isTable);
  const out: Record<string, ProjectFlowFacts> = {};
  for (const [version, value] of Object.entries(byVersion)) {
    const field = `[${id}.${version}]`;
    if (!firmware.some((f) => f.version === version))
      throw new Error(`${file}: ${field} requires a registered firmware version`);
    const t = need(file, field, value, isTable);
    const addr = (name: string, x: unknown) => {
      if (!isAddress(x)) throw new Error(`${file}: ${field} ${name} must be a 32-bit address`);
      return x;
    };
    const words = t.transport_words;
    if (!Array.isArray(words) || words.length === 0)
      throw new Error(`${file}: ${field} transport_words must list addresses`);
    const small = (what: string, from: Table, name: string, max = 0xffff) => {
      const x = from[name];
      if (!isInt(x) || x < 0 || x > max) throw new Error(`${file}: ${field} ${what} ${name} is invalid`);
      return x;
    };
    const slots = need(file, `${field} slot_table`, t.slot_table, isTable);
    const views = need(file, `${field} views`, t.views, isTable);
    const progress = views.progress;
    if (!Array.isArray(progress) || progress.length === 0)
      throw new Error(`${file}: ${field} views.progress must list class words`);
    const confirm = need(file, `${field} confirm_text`, t.confirm_text, isTable);
    const popup = need(file, `${field} popup_text`, t.popup_text, isTable);
    const kind = need(file, `${field} list_kind`, t.list_kind, isTable);
    const menuItems = t.project_menu_items;
    if (!isInt(menuItems) || menuItems < 1 || menuItems > 16)
      throw new Error(`${file}: ${field} project_menu_items must be 1 to 16`);
    const menu = need(file, `${field} menu`, t.menu, isTable);
    const view = (name: string) => addr(`views.${name}`, views[name]);
    out[version] = {
      transportWords: words.map((w) => addr('transport_words', w)),
      currentSlotByte: addr('current_slot_byte', t.current_slot_byte),
      mmcfsPointer: addr('mmcfs_pointer', t.mmcfs_pointer),
      projectMenuItems: menuItems,
      confirmText: { line1: small('confirm_text', confirm, 'line1'), line2: small('confirm_text', confirm, 'line2') },
      popupText: {
        linesBegin: small('popup_text', popup, 'lines_begin'),
        linesEnd: small('popup_text', popup, 'lines_end'),
      },
      listKind: {
        offset: small('list_kind', kind, 'offset'),
        load: small('list_kind', kind, 'load', 255),
        saveAs: small('list_kind', kind, 'save_as', 255),
        callbackOffset: small('list_kind', kind, 'callback_offset'),
      },
      menu: {
        viewOffset: small('menu', menu, 'view_offset'),
        itemsBegin: small('menu', menu, 'items_begin'),
        itemsEnd: small('menu', menu, 'items_end'),
        selected: small('menu', menu, 'selected'),
        entrySize: small('menu', menu, 'entry_size'),
        itemLabel: small('menu', menu, 'item_label'),
        itemId: small('menu', menu, 'item_id'),
      },
      slotTable: {
        offset: small('slot_table', slots, 'offset'),
        count: small('slot_table', slots, 'count'),
        stride: small('slot_table', slots, 'stride'),
        nameOffset: small('slot_table', slots, 'name_offset'),
        nameLength: small('slot_table', slots, 'name_length'),
      },
      views: {
        main: view('main'),
        helpBubble: view('help_bubble'),
        popup: view('popup'),
        settings: view('settings'),
        project: view('project'),
        list: view('list'),
        nameEditor: view('name_editor'),
        confirm: view('confirm'),
        progress: progress.map((w) => addr('views.progress', w)),
      },
    };
  }
  return out;
}

function stimulusParams(id: string, v: unknown): Record<string, MidiParam> {
  const file = 'stimulus.toml';
  const raw = need(file, `[${id}.params]`, isTable(v) ? v.params : undefined, isTable);
  const params: Record<string, MidiParam> = {};
  for (const [name, p] of Object.entries(raw)) {
    const t = need(file, `[${id}.params] ${name}`, p, isTable);
    if (!isInt(t.cc) || t.cc < 0 || t.cc > 127) throw new Error(`${file}: [${id}.params] ${name}: cc must be 0 to 127`);
    params[name] = { cc: t.cc };
  }
  return params;
}

function table(file: string, text: string): Table {
  try {
    return parseToml(text) as Table;
  } catch (e) {
    throw new Error(`${file}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** `base` with the Workbench-only facts added to copies of its records; `base` stays as it is. */
export function withWorkbenchFacts(base: Registry, sources: WorkbenchSources): WorkbenchRegistry {
  const flow = table('project-flow.toml', sources.projectFlow);
  const stimulus = table('stimulus.toml', sources.stimulus);
  const devices = base.devices.map((record): WorkbenchRecord => {
    const file = `${record.stem}.toml`;
    const text = sources.devices[file];
    const doc = text === undefined ? {} : table(`devices/${file}`, text);
    const out: WorkbenchRecord = { ...record };
    const keys = inputKeys(file, doc.input);
    if (keys) out.inputKeys = keys;
    const words = fxSendWords(file, doc.fx);
    if (words) out.fxSendWords = words;
    const facts = projectFlow(record.id, flow[record.id], record.firmware);
    if (facts) out.projectFlow = facts;
    if (stimulus[record.id] !== undefined && record.midi)
      out.midi = {
        ...record.midi,
        params: { ...record.midi.params, ...stimulusParams(record.id, stimulus[record.id]) },
      };
    return out;
  });
  const get = (id: string): WorkbenchRecord => {
    base.get(id);
    return devices.find((d) => d.id === id)!;
  };
  return { devices, ids: base.ids, runtimeIds: base.runtimeIds, device: base.device, get };
}
