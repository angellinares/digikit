import { scheduledTurns } from '@digi/test-support';
import { expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { record } from '@digi/regression/runtime/artifacts.ts';
import { shot } from '@digi/regression/runtime/fx-session.ts';
import { portDeclaration } from '@digi/regression/runtime/device-data.ts';
import { installModule } from '@digi/regression/runtime/module-install.ts';
import { moduleArtifact } from '@digi/regression/runtime/module-artifact.ts';
import { memory } from '@digi/regression/runtime/memory.ts';
import { panelKeys } from '@digi/regression/runtime/flows/panel-keys.ts';
import { expectNoRefusedCalls } from '@digi/regression/runtime/service-symbols.ts';
import { prepareRuntimePlan } from '@digi/regression/runtime/runtime-plan.ts';
import { expectRuntimeReady } from '@digi/regression/runtime/ready.ts';
import { runtimeTests } from '@digi/regression/runtime/runtime-tests.ts';

/** `DK_PARAM_E_STATE` (sdk/include/dk/platform/param.h). */
const DK_PARAM_E_STATE = -0x10001;

runtimeTests(
  'native callback page cycles and routes PARAM and LOCAL turns',
  async (runtime) => {
    const { session, dk } = runtime;
    await expectRuntimeReady(session);
    const device = session.options.device;
    await installModule(dk, 'test/native-page', moduleArtifact(device, 'test/native-page'), { device, session });
    const ui = panelKeys(runtime);
    const turns = scheduledTurns(session, runtime.clock);
    const artifacts = path.join(session.runDir, 'native-page-proof');
    fs.mkdirSync(artifacts, { recursive: true });
    // The native page logic lives in machines.dks: its state has no image symbol; the test reads the firmware's font operand and the service's refusal count.
    const plan = await prepareRuntimePlan(session, artifacts, ['DKRT_STATE']);
    const mem = memory(session);
    const source = session.options.device === 'dt2' ? 'SRC' : 'SYN';
    async function choose(position: number) {
      await ui.tap('NO');
      await ui.chord('FUNC', source);
      for (let i = 0; i < 16; i++) await ui.tap('UP');
      for (let i = 0; i < position; i++) await ui.tap('DOWN');
      await ui.tap('YES');
      await ui.tap('YES');
    }
    async function observed() {
      const reply = await dk.request(0x3e);
      expect(reply.status).toBe(0);
      // 8 words: draws, events, track, start, end, zoom, level seen, and the answer of dk_param_get in the last turn callback.
      expect(reply.body).toHaveLength(32);
      const values = Buffer.from(reply.body);
      return {
        draws: values.readUInt32BE(0),
        events: values.readUInt32BE(4),
        track: values.readUInt32BE(8),
        start: values.readInt32BE(12),
        end: values.readInt32BE(16),
        zoom: values.readInt32BE(20),
        param: values.readInt32BE(28),
      };
    }
    await ui.chord('TRK', 'TRIG 1');
    const position = session.options.device === 'dt2' ? 7 : 5;
    await choose(position);
    await shot(session, artifacts, 'page-zero');
    await ui.tap(source);
    // Depending on the menu's restored page, one further source press reaches page one.
    if ((await observed()).draws === 0) await ui.tap(source);
    const before = await observed();
    record(artifacts, 'page-one-before', before);
    const owner = (await dk.modules())[0]!.types[0]!;
    const operand = portDeclaration(session.options.device, session.options.firmware).anchor!.find(
      (anchor) => anchor.name === 'cf.page.data.native_font_operand',
    )!.addr!;
    const font = await mem.cf(operand);
    record(artifacts, 'native-binding-evidence', {
      owner,
      font,
      fontWords: await mem.words(font, 5),
    });
    await shot(session, artifacts, 'page-one');
    expect(before.draws, 'custom page draw callback ran').toBeGreaterThan(0);
    expect(before.track).toBe(0);
    await turns.burst('ENC A', 30, 4, 2);
    await ui.settle(300); // the panel tick drains its accumulated delta in bounded chunks
    const left = await observed();
    record(artifacts, 'after-A', left);
    expect(left.start, 'A edits START through the native path').toBeGreaterThan(before.start);
    expect(left.end).toBe(before.end);
    await turns.burst('ENC H', 30, -4, 2);
    await ui.settle(300);
    const right = await observed();
    record(artifacts, 'after-H', right);
    expect(right.end, 'H edits the existing END word').toBeLessThan(left.end);
    expect(right.start).toBe(left.start);
    await ui.turn('ENC C', 4);
    const local = await observed();
    record(artifacts, 'page-one-after-turns', { before, left, right, local });
    await shot(session, artifacts, 'page-one-after-turns');
    expect(local.events - right.events, 'one LOCAL callback per turn').toBe(1);
    expect(local.zoom - right.zoom).toBe(4);
    // the turn callback called dk_param_get: a page turn ends the click flow, so the service answers DK_PARAM_E_STATE; the call entered the machines service outside its owner
    // (the native turn runs in the act phase of a step), so the owner refused nothing
    expect(local.param, 'dk_param_get from the turn callback answers E_STATE').toBe(DK_PARAM_E_STATE);
    await expectNoRefusedCalls(runtime, plan, 'machines');
    expect([local.start, local.end]).toEqual([right.start, right.end]);
    await ui.turn('ENC B', 4);
    const unused = await observed();
    expect([unused.start, unused.end, unused.zoom, unused.events]).toEqual([
      local.start,
      local.end,
      local.zoom,
      local.events,
    ]);
    // Page zero retains its ordinary mapping: END (word 1) is on C on both devices (shared knob map); cycling restores saved words.
    await ui.tap(source);
    await turns.burst('ENC C', 30, -4, 2);
    await ui.settle(300);
    await ui.tap(source);
    const normal = await observed();
    expect(normal.end).toBeLessThan(local.end);
    expect(normal.zoom).toBe(local.zoom);
    for (let i = 0; i < 2; i++) {
      await ui.chord('TRK', 'TRIG 2');
      await choose(position);
      await ui.tap(source);
      if ((await observed()).track !== 1) await ui.tap(source);
      expect((await observed()).track, 'new track reaches its custom page').toBe(1);
      await ui.chord('TRK', 'TRIG 1');
      await ui.tap(source);
      if ((await observed()).track !== 0) await ui.tap(source);
      expect((await observed()).track).toBe(0);
    }
    await choose(0);
    const stock = await observed();
    await ui.tap(source);
    await ui.turn('ENC A', 1);
    expect((await observed()).events).toBe(stock.events);
    await choose(position);
    await ui.tap(source);
    if ((await observed()).draws === stock.draws) await ui.tap(source);
    expect((await observed()).draws).toBeGreaterThan(stock.draws);
    await session.expectNoFault('native callback page');
  },
  { dsp: 'sharc' },
);
