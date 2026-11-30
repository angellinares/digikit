import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadDevices } from '@digi/devices/node';
import { withWorkbenchFacts } from '../src/data/workbench-devices.ts';
import { loadWorkbenchDevices } from '../src/node/workbench-devices.ts';
import { panelKeys } from '../src/audition/project-panel.ts';
import { projectStateFor } from '../src/audition/project-state.ts';
import { menuReaderFor } from '../src/audition/menu-reader.ts';

const registry = loadWorkbenchDevices();
const syntakt = registry.get('st');
const facts = syntakt.projectFlow!['1.42']!;

/** A device memory of sparse bytes: PEEK answers what a test wrote and 0 elsewhere. */
class Memory {
  private readonly bytes = new Map<number, number>();
  u32(address: number, value: number) {
    for (let i = 0; i < 4; i++) this.bytes.set(address + i, (value >>> (24 - 8 * i)) & 0xff);
  }
  text(address: number, text: string) {
    [...text].forEach((c, i) => this.bytes.set(address + i, c.charCodeAt(0)));
  }
  byte(address: number, value: number) {
    this.bytes.set(address, value);
  }
  peek = async (address: number, length: number) =>
    Uint8Array.from({ length }, (_, i) => this.bytes.get(address + i) ?? 0);
  /** A copy-on-write string: the length sits 0xc bytes before the characters. */
  cow(characters: number, text: string) {
    this.u32(characters - 0xc, text.length);
    this.text(characters, text);
    return characters;
  }
}

const clock = { now: async () => 0, pause: async () => {}, pauseEmulated: async () => {} };

function session(memory: Memory, view: { classId: number; object: number }) {
  const fake = {
    peek: memory.peek,
    clock,
    info: async () => ({ port: 'fake', log_sink: 1 }),
    viewObserver: async () => ({ supported: true, enabled: true, generation: 1, snapshot: view }),
    setViewObserver: async () => ({ generation: 1 }),
  };
  return fake as unknown as Parameters<typeof projectStateFor>[0] & Parameters<typeof menuReaderFor>[0];
}

describe('Workbench project flow on Syntakt 1.42', () => {
  it('has the project flow facts and the panel keys of the device file', () => {
    expect(syntakt.projectFlow?.['1.42']).toBeDefined();
    const keys = panelKeys(syntakt);
    expect(keys.AMP).toBe(syntakt.inputKeys!.AMP);
    expect(keys.FX).toBe(syntakt.inputKeys!.FX);
  });

  it('rejects a table for a firmware version the device file does not register', () => {
    const dir = fileURLToPath(new URL('../../../devices', import.meta.url));
    const devices = Object.fromEntries(['syntakt.toml'].map((name) => [name, readFileSync(`${dir}/${name}`, 'utf8')]));
    const sources = (projectFlow: string) => ({ devices, projectFlow, stimulus: '' });
    const flow = readFileSync(
      fileURLToPath(new URL('../src/data/device-facts/project-flow.toml', import.meta.url)),
      'utf8',
    );
    expect(() => withWorkbenchFacts(loadDevices(dir), sources(flow))).not.toThrow();
    expect(() => withWorkbenchFacts(loadDevices(dir), sources(flow.replace('[st."1.42"]', '[st."0.0"]')))).toThrow(
      /requires a registered firmware version/,
    );
  });

  it('reads the slot table from the record offset of its device (the MmcFs object holds it 0xc in on Syntakt)', async () => {
    const memory = new Memory();
    const mmcfs = 0x44a00000;
    memory.u32(facts.mmcfsPointer, mmcfs);
    const record = (slot: number) => mmcfs + facts.slotTable.offset + slot * facts.slotTable.stride;
    memory.byte(record(2), 1);
    memory.text(record(2) + facts.slotTable.nameOffset, 'KICK LOOP');
    memory.byte(record(128), 1);
    memory.text(record(128) + facts.slotTable.nameOffset, 'MIRROR');
    memory.byte(facts.currentSlotByte, 0xff);
    const state = await projectStateFor(session(memory, { classId: facts.views.main, object: 0x40000000 }), facts);
    expect(await state.occupied()).toEqual([
      { slot: 2, name: 'KICK LOOP' },
      { slot: 128, name: 'MIRROR' },
    ]);
    expect(await state.currentSlot()).toBe(-1);
    expect(await state.transportStopped()).toBe(true);
    memory.u32(facts.transportWords[1]!, 1);
    expect(await state.transportStopped()).toBe(false);
    expect(await state.topView()).toBe(facts.views.main);
  });

  it('reads the dialog lines and the list kind at the offsets of its object', async () => {
    const memory = new Memory();
    const object = 0x44b00000;
    memory.u32(object + facts.confirmText.line1, memory.cow(0x44c00010, 'ANY CHANGES WILL BE LOST.'));
    memory.u32(object + facts.confirmText.line2, memory.cow(0x44c00100, 'PROCEED WITH LOADING? Y/N'));
    const state = await projectStateFor(session(memory, { classId: facts.views.confirm, object }), facts);
    expect(await state.confirmText()).toBe('ANY CHANGES WILL BE LOST. PROCEED WITH LOADING? Y/N');
    memory.byte(object + facts.listKind.offset, facts.listKind.saveAs);
    expect(await state.listKind()).toBe('manage');
    memory.u32(object + facts.listKind.callbackOffset, 0x40100000);
    expect(await state.listKind()).toBe('saveAs');
  });

  it('reads the rows and the selected row of the menu behind the observer object', async () => {
    const memory = new Memory();
    const menu = 0x44d00000;
    const object = menu + facts.menu.viewOffset;
    const items = 0x44d10000;
    const labels = ['PROJECT', 'SONG', 'PATTERN'];
    memory.u32(menu + facts.menu.itemsBegin, items);
    memory.u32(menu + facts.menu.itemsEnd, items + labels.length * facts.menu.entrySize);
    memory.u32(menu + facts.menu.selected, 1);
    labels.forEach((label, row) => {
      const item = 0x44d20000 + row * 0x100;
      const block = item + 0x80;
      memory.u32(items + row * facts.menu.entrySize, item);
      memory.u32(item + facts.menu.itemLabel, block);
      memory.u32(block, memory.cow(item + 0xa0, label));
    });
    const reader = menuReaderFor(session(memory, { classId: facts.views.settings, object }), facts.menu);
    expect(await reader.read()).toEqual({ view: facts.views.settings, labels, selected: 1 });
  });
});
