import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Sample, prepareUpload } from '@digi/dk-session/dksample';
import { buildCard } from '@digi/regression/runtime/card-store.ts';
import { deviceProfile } from '@digi/regression/runtime/device-data.ts';
import { selectDevices, skipEmptyHalf } from '@digi/regression/runtime/devices.ts';
import { sampleWav } from '@digi/regression/runtime/fixtures.ts';
import { word } from '@digi/regression/runtime/guest-access.ts';
import { moduleArtifact, moduleStorePath } from '@digi/regression/runtime/module-artifact.ts';
import { liveOptions } from '@digi/regression/runtime/live-options.ts';
import { seedSettingsCard } from '@digi/regression/runtime/project-kit.ts';
import { neededServices, portFile, servicePath } from '@digi/regression/runtime/service-files.ts';
import { pollEmulated } from '@digi/regression/runtime/waits.ts';
import { expectRuntimeBoot } from '@digi/regression/runtime-boot.ts';
import { withPatchedSession } from '@digi/regression/patched-session.ts';
import { measure, parseFloatWav } from '../../../../../../packages/sharc-rig-kit/src/pcmpin.ts';
import { MS, repoRoot, stepWithProgress, type Session } from '@digi/test-support';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';

const fixture = { id: 'test/peer-machine', devices: ['st'] as const };
const shot = 'digikit/shot';
const samplePath = 'peer-fixture';
const title = 'Peer renderer selection';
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
  describe('Peer renderer selection', () => {
    let dir: string | undefined;
    afterAll(() => {
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    });
    const pack = (id: string) => ({ name: moduleStorePath(device, id), file: moduleArtifact(device, id) });
    const rendererPack = pack(fixture.id);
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
        const services = neededServices([rendererPack.file, shotPack.file, debug.file]).map(({ service, moduleId }) => ({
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
    // These are the peer-owned words of PeerAudioWire.
    const word_ = (offset: number) => {
      const mailbox = deviceProfile(device).adapter?.peer_audio?.main_mailbox;
      if (mailbox === undefined) throw new Error('peer capability has no MAIN mailbox');
      return word(handle.runtime.session, mailbox + offset);
    };
    const sample = () => word_(0x2c);
    const lane = () => word_(0x1f4);
    const notes = () => word_(0x1f8);
    const renderer = () => word_(0x1fc);

    beforeAll(async () => {
      const { session, ui } = handle.runtime;
      await expectRuntimeBoot(handle.runtime);
      await ui.tap(1, tap);
      await ui.tap(37, tap);
      await ui.tap(38, tap);
      stock = await captureTrig(session, 'stock', notes);
      firmware = (await session.status()).firmware?.syx_sha256;
    });

    test('stock firmware has no renderer, starts no peer note and plays converter audio', () => {
      expect(firmware).toMatch(/^[a-f0-9]{64}$/);
      expect(stock.starts).toBe(0);
      expect(stock.signal.peak_db).toBeGreaterThan(-55);
    });

    test('stock firmware has no active renderer and binds no lane', async () => {
      expect(await renderer()).toBe(0);
      expect(await lane()).toBe(0);
    });

    // Each renderer is installed, played and unloaded in turn; the cases of one renderer run in order.
    function renderer_(name: string, file: ReturnType<typeof pack>, assertBands: (playback: Signal['signal']) => void, before?: () => Promise<void>) {
      describe(`renderer ${name}`, () => {
        let playback: Signal;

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

          await ui.tap(1, tap);
          await ui.tap(37, tap);
          let loads: Awaited<ReturnType<typeof dk.loadStates>> = [];
          await pollEmulated(
            session,
            async () => {
              loads = await dk.loadStates();
              const load = loads.find((m) => m.name === path.basename(file.name));
              if (load && load.result < 0) throw new Error(`${name} load failed: ${JSON.stringify(load)}`);
              return renderer();
            },
            (n) => n !== 0,
            { emulatedMs: 20_000, message: `the peer activates ${name}` },
          ).catch((e: unknown) => {
            throw new Error(`Last load states for ${name}: ${JSON.stringify(loads)}`, { cause: e });
          });
          await pollEmulated(session, sample, (n) => n !== 0, {
            emulatedMs: 20_000,
            message: `the peer publishes the sample for ${name}`,
          });
        });

        test('a trig binds digital track 1 and the peer starts one note', async () => {
          const { session, ui } = handle.runtime;
          await ui.tap(38, tap);
          expect(await lane()).toBe(0);
          await ui.tap(20, tap);
          await ui.tap(20, tap);
          for (let i = 0; i < 50; ++i) await ui.tap(30, tap);
          await ui.tap(39, tap);
          await pollEmulated(session, lane, (n) => n === 1, {
            emulatedMs: 5000,
            message: `the native picker binds ${name} to digital track 1`,
          });
          playback = await captureTrig(session, name, notes);
          expect(playback.starts, `${name} note starts during one paused panel tap (${playback.interval})`).toBe(1);
        });

        test('the renderer sounds as its pack defines it', () => {
          assertBands(playback.signal);
        });

        test('unload frees the lane and restores stock converter audio', async () => {
          const { session, dk } = handle.runtime;
          expect(await dk.unloadAndWait(file.name)).toEqual({ result: 0, unloaded: true });
          expect(await renderer()).toBe(0);
          expect(await lane()).toBe(0);
          const restored = await captureTrig(session, `stock-after-${name}`, notes);
          expect(restored.starts).toBe(0);
          expect(restored.signal.peak_db).toBeGreaterThan(-55);
          expect(Math.abs(restored.signal.peak_db - stock.signal.peak_db)).toBeLessThan(8);
          // The renderer's own band must not remain in the restored output.
          expect(band(playback.signal, name === 'fixture' ? 880 : 440)
            - Math.max(band(stock.signal, name === 'fixture' ? 880 : 440), band(restored.signal, name === 'fixture' ? 880 : 440)))
            .toBeGreaterThan(12);
        });
      });
    }

    renderer_('fixture', rendererPack, (p) => {
      // The independent fixture rectifies the 440 Hz sample into an octave.
      expect(band(p, 880)).toBeGreaterThan(-45);
      expect(band(p, 880) - band(p, 440)).toBeGreaterThan(3);
    });

    renderer_('shot', shotPack, (p) => {
      // The shipped pack plays the unmodified fundamental through the same converter.
      expect(band(p, 440)).toBeGreaterThan(-60);
    }, async () => {
      // A deliberate third short boot would exercise the safe-mode threshold, not a renderer swap.
      const events = await handle.runtime.listen({ fromBoot: true });
      await events.until('STABLE', undefined, { withinMs: 65_000 });
    });

    test('no fault was raised', async () => {
      handle.runtime.session.keepDiagnostics();
      await handle.runtime.session.expectNoFault('peer picker');
    });
  });
}
