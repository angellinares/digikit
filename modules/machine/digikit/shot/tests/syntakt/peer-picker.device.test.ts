import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withViewObserver, type RuntimeEvents } from '@digi/dk-session';
import { Sample, prepareUpload } from '@digi/dk-session/dksample';
import { buildCard } from '@digi/regression/runtime/card-store.ts';
import { deviceProfile } from '@digi/regression/runtime/device-data.ts';
import { selectDevices, skipEmptyHalf } from '@digi/regression/runtime/devices.ts';
import { sampleWav } from '@digi/regression/runtime/fixtures.ts';
import { word } from '@digi/regression/runtime/guest-access.ts';
import { moduleArtifact, moduleStorePath } from '@digi/regression/runtime/module-artifact.ts';
import { installedPeerSlot, openMachineList, turnSmpToFirstSample, viewWatch, waitPeerBind } from '@digi/regression/runtime/machine-list.ts';
import { liveOptions } from '@digi/regression/runtime/live-options.ts';
import { seedSettingsCard } from '@digi/regression/runtime/project-kit.ts';
import { neededServices, portFile, servicePath } from '@digi/regression/runtime/service-files.ts';
import { pollEmulated } from '@digi/regression/runtime/waits.ts';
import { expectRuntimeBoot } from '@digi/regression/runtime-boot.ts';
import { withPatchedSession } from '@digi/regression/patched-session.ts';
import { measure, parseFloatWav } from '../../../../../../packages/sharc-rig-kit/src/pcmpin.ts';
import { MS, repoRoot, stepWithProgress, type Session } from '@digi/test-support';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';

const fixture = { id: 'test/sine', devices: ['st'] as const };
const shot = 'digikit/shot';
const samplePath = 'peer-fixture';
const title = 'Peer machine selection';
const selected = selectDevices(fixture.devices);
skipEmptyHalf(selected, title);

async function captureTrig(session: Session, name: string, notes: () => Promise<number>) {
  const wav = path.join(session.runDir, `${name}.wav`);
  const { client } = session;
  await client.call('run.mode', { mode: 'paused' });
  let starts: number;
  let interval: string;
  try {
    await client.call('pcm.tap', { action: 'capture', path: wav });
    try {
      const before = await notes();
      const start = await session.status();
      await client.inputTap(1, 60 * MS);
      await stepWithProgress(client, 280 * MS);
      starts = (await notes()) - before;
      const end = await session.status();
      interval = `epoch ${start.epoch}, MAIN instructions ${start.cf.icount}–${end.cf.icount}`;
    } finally {
      await client.call('pcm.tap', { action: 'capture_stop' });
    }
  } finally {
    await client.call('run.mode', { mode: 'free' });
  }
  const { samples, rate, channels } = parseFloatWav(fs.readFileSync(wav));
  return { signal: measure(samples, { rate, channels, windowFrames: 4096 }).fp, starts, interval };
}

function band(note: Awaited<ReturnType<typeof captureTrig>>['signal'], hz: number) {
  const index = note.bandHz.reduce((best, center, next) =>
    Math.abs(center - hz) < Math.abs(note.bandHz[best]! - hz) ? next : best, 0);
  return note.bandDb[index]!;
}

type Signal = Awaited<ReturnType<typeof captureTrig>>;

for (const device of selected) {
  describe('Peer machine selection', () => {
    let dir: string | undefined;
    afterAll(() => {
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    });
    const pack = (id: string) => ({ name: moduleStorePath(device, id), file: moduleArtifact(device, id) });
    const sinePack = pack(fixture.id);
    const shotPack = pack(shot);
    const debug = pack('digikit/debug');
    // The peer is not a SHARC: like the voice-path test's st half, the session boots cold and captures the peer's audio.
    const handle = withPatchedSession({
      ...liveOptions(device, { fresh: true }),
      dsp: 'cold',
      async cardImage() {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'peer-picker-'));
        const wasm = path.join(repoRoot(), 'apps/web/public/dksample.wasm');
        const sample = await Sample.create(Uint8Array.from(fs.readFileSync(wasm)));
        const prepared = prepareUpload(sample, 'peer-fixture.wav', sampleWav(1));
        const native = path.join(dir, 'sample.bin');
        fs.writeFileSync(native, prepared.stored);
        const services = neededServices([sinePack.file, shotPack.file, debug.file]).map(({ service, moduleId }) => ({
          name: servicePath(service), file: moduleArtifact(device, moduleId),
        }));
        const card = await buildCard(device, {
          dir,
          modules: [portFile(device), ...services, debug, { name: `samples/${samplePath}`, file: native }],
          selection: [debug.name],
        });
        // This flow tests swapping packs, not the sample browser. Give SHOT a saved sample.
        seedSettingsCard(card, device, [[`${shot}/pool.0`, Buffer.from(samplePath).toString('hex')]]);
        return card;
      },
    }, title);

    const tap = { holdMs: 40, until: { drained: true } } as const;
    let stock: Signal;
    let firmware: string | undefined;
    // These are the peer-owned words of PeerAudioWire (runtime/platform/peer-audio/src/wire.h): the installed voice types and the voices the host started.
    const mailbox = () => {
      const address = deviceProfile(device).adapter?.peer_audio?.main_mailbox;
      if (address === undefined) throw new Error('peer capability has no MAIN mailbox');
      return address;
    };
    const word_ = (offset: number) => word(handle.runtime.session, mailbox() + offset);
    const types = () => word_(0x1f4);
    const notes = () => word_(0x1f8);

    beforeAll(async () => {
      const { session, ui } = handle.runtime;
      await expectRuntimeBoot(handle.runtime);
      await ui.tap(1, tap);
      await ui.tap(37, tap);
      await ui.tap(38, tap);
      stock = await captureTrig(session, 'stock', notes);
      firmware = (await session.status()).firmware?.syx_sha256;
    });

    test('stock firmware starts no peer note and plays converter audio', () => {
      expect(firmware).toMatch(/^[a-f0-9]{64}$/);
      expect(stock.starts).toBe(0);
      expect(stock.signal.peak_db).toBeGreaterThan(-55);
    });

    test('stock firmware has no installed peer voice type', async () => {
      expect(await types()).toBe(0);
    });

    // Each machine is installed, played and unloaded in turn; the cases of one machine run in order.
    // `ownHz` is a band that only the machine's own sound has, to prove it is gone after unload.
    function machine_(name: string, file: ReturnType<typeof pack>, ownHz: number | undefined, before?: () => Promise<void>) {
      describe(`machine ${name}`, () => {
        let playback: Signal;
        let events: RuntimeEvents;
        let slot = 0;

        test('the picker hook offers the run-time row of the installed pack', async () => {
          const { session, ui, dk } = handle.runtime;
          await before?.();
          const bytes = fs.readFileSync(file.file);
          await dk.put(file.name, bytes);
          expect(await dk.verifyFile(file.name, bytes)).toBe(true);
          await dk.select([file.name, debug.name]);
          const epoch = Number((await session.status()).epoch);
          await dk.restart();
          await pollEmulated(
            session,
            async () => {
              const s = await session.status();
              return Number(s.epoch) > epoch && s.cf.ready;
            },
            Boolean,
            { emulatedMs: 30_000, message: `the ${name} selection boot is ready` },
          );
          const bootSelection = await dk.loadStates();
          expect(bootSelection.filter((m) => m.result < 0), `the ${name} boot did not skip or refuse modules`).toEqual([]);
          expect(bootSelection).toEqual(
            expect.arrayContaining([expect.objectContaining({ name: path.basename(file.name), result: expect.any(Number) })]),
          );
          await dk.waitForBoot();
          expect((await session.status()).firmware?.syx_sha256).toBe(firmware);

          events = await handle.runtime.listen({ fromBoot: true });
          await ui.tap(1, tap);
          await ui.tap(37, tap);
          let loads: Awaited<ReturnType<typeof dk.loadStates>> = [];
          await pollEmulated(
            session,
            async () => {
              loads = await dk.loadStates();
              const load = loads.find((m) => m.name === path.basename(file.name));
              if (load && load.result < 0) throw new Error(`${name} load failed: ${JSON.stringify(load)}`);
              return types();
            },
            (n) => n !== 0,
            { emulatedMs: 20_000, message: `the peer installs the voice of ${name}` },
          ).catch((e: unknown) => {
            throw new Error(`Last load states for ${name}: ${JSON.stringify(loads)}`, { cause: e });
          });
          // The peer's voice commands name its slot of the voice arena: the bit that appeared in voiceTypes.
          slot = installedPeerSlot(0, await types());
          if (file === shotPack) {
            // The samples service publishes the saved pool entry to the peer's SampleStore; a note before that is silent.
            const load = await events.until('POOL_LOAD', undefined, { withinMs: 20_000 });
            expect(load.args[1]! | 0, 'the peer acknowledged the publication').toBe(0);
          }
        });

        test('a trig binds digital track 1 and the peer starts one note', async () => {
          const { session, ui } = handle.runtime;
          await ui.tap(38, tap);
          // Choose the digikit row of the machine list on track 1: the machines service binds the lane without a stock machine change.
          await withViewObserver(handle.runtime.dk, events, async (_base, generation) => {
            const list = await openMachineList(handle.runtime, viewWatch(handle.runtime.dk, generation), 0);
            await list.moveToRuntimeRow();
            await list.confirm();
          });
          await waitPeerBind(handle.runtime, mailbox(), slot, 0);
          // On the Syntakt a digikit machine choice does not reset the track's knobs to the machine's defaults (open item), so the test selects the sample.
          if (file === shotPack) await turnSmpToFirstSample(handle.runtime, events, device, 1);
          playback = await captureTrig(session, name, notes);
          expect(playback.starts, `${name} note starts during one paused panel tap (${playback.interval})`).toBe(1);
        });

        test('the machine sounds', () => {
          expect(playback.signal.peak_db, `${name} is audible`).toBeGreaterThan(-60);
        });

        test('unload removes the voice type and restores stock converter audio', async () => {
          const { session, dk } = handle.runtime;
          expect(await dk.unloadAndWait(file.name)).toEqual({ result: 0, unloaded: true });
          expect(await types()).toBe(0);
          const restored = await captureTrig(session, `stock-after-${name}`, notes);
          expect(restored.starts).toBe(0);
          expect(restored.signal.peak_db).toBeGreaterThan(-55);
          expect(Math.abs(restored.signal.peak_db - stock.signal.peak_db)).toBeLessThan(8);
          // The machine's own band must not remain in the restored output.
          if (ownHz !== undefined) {
            expect(band(playback.signal, ownHz) - Math.max(band(stock.signal, ownHz), band(restored.signal, ownHz))).toBeGreaterThan(12);
          }
        });
      });
    }

    machine_('sine', sinePack, undefined);

    machine_('shot', shotPack, 440, async () => {
      // A deliberate third short boot would exercise the safe-mode threshold, not a machine swap.
      const events = await handle.runtime.listen({ fromBoot: true });
      await events.until('STABLE', undefined, { withinMs: 65_000 });
    });

    test('no fault was raised', async () => {
      handle.runtime.session.keepDiagnostics();
      await handle.runtime.session.expectNoFault('peer picker');
    });
  });
}
