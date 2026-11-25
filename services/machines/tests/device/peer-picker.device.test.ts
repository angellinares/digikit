import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Sample, prepareUpload } from '@digi/dk-session/dksample';
import { buildCard } from '@digi/regression/runtime/card-store.ts';
import { deviceProfile } from '@digi/regression/runtime/device-data.ts';
import { FIRMWARE, selectDevices, skipEmptyHalf } from '@digi/regression/runtime/devices.ts';
import { sampleWav } from '@digi/regression/runtime/fixtures.ts';
import { word } from '@digi/regression/runtime/guest-access.ts';
import { moduleArtifact, moduleStorePath } from '@digi/regression/runtime/install.ts';
import { liveOptions } from '@digi/regression/runtime/live-options.ts';
import { neededServices, portFile, servicePath } from '@digi/regression/runtime/service-files.ts';
import { pollEmulated } from '@digi/regression/runtime/waits.ts';
import { expectRuntimeBoot, withPatchedSession } from '@digi/regression/support.ts';
import { measure, parseFloatWav } from '../../../../packages/sharc-rig-kit/src/pcmpin.ts';
import { MS, repoRoot, stepWithProgress, type Device, type Session } from '@digi/test-support';
import { afterAll, describe, expect, test } from 'vitest';

const fixture = 'test/peer-machine';
const title = 'the native picker selects a packed renderer and stock audio returns on retirement';
const targets = (Object.keys(FIRMWARE) as Device[]).filter((id) => deviceProfile(id).capabilities.peer_audio);
const selected = selectDevices(targets);
skipEmptyHalf(selected, title);

async function captureTrig(session: Session, name: string) {
  const wav = path.join(session.runDir, `${name}.wav`);
  const { client } = session;
  await client.call('run.mode', { mode: 'paused' });
  try {
    await client.call('pcm.tap', { action: 'capture', path: wav });
    try {
      await client.inputTap(1, 60 * MS);
      await stepWithProgress(client, 280 * MS);
    } finally {
      await client.call('pcm.tap', { action: 'capture_stop' });
    }
  } finally {
    await client.call('run.mode', { mode: 'free' });
  }
  const { samples, rate, channels } = parseFloatWav(fs.readFileSync(wav));
  return measure(samples, { rate, channels, windowFrames: 4096 }).fp;
}

function band(note: Awaited<ReturnType<typeof captureTrig>>, hz: number) {
  const index = note.bandHz.reduce((best, center, next) =>
    Math.abs(center - hz) < Math.abs(note.bandHz[best]! - hz) ? next : best, 0);
  return note.bandDb[index]!;
}

for (const device of selected) {
  describe('Syntakt peer renderer selection', () => {
    let dir: string | undefined;
    afterAll(() => {
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    });
    const paths = [fixture, 'digikit/debug'].map((id) => ({
      name: moduleStorePath(device, id), file: moduleArtifact(device, id),
    }));
    const handle = withPatchedSession({
      ...liveOptions(device, { patchSet: 'emulator-peer-rows', fresh: true }),
      dsp: 'cold',
      async cardImage() {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'peer-picker-'));
        const wasm = path.join(repoRoot(), 'apps/web/public/dksample.wasm');
        const sample = await Sample.create(Uint8Array.from(fs.readFileSync(wasm)));
        const prepared = prepareUpload(sample, 'peer-fixture.wav', sampleWav(1));
        const native = path.join(dir, 'sample.bin');
        fs.writeFileSync(native, prepared.stored);
        const services = neededServices(paths.map((p) => p.file)).map(({ service, moduleId }) => ({
          name: servicePath(service), file: moduleArtifact(device, moduleId),
        }));
        return buildCard(device, {
          dir,
          modules: [portFile(device), ...services, ...paths, { name: 'samples/peer-fixture', file: native }],
          selection: paths.map((p) => p.name),
        });
      },
    }, title);

    test(title, async () => {
      const rt = handle.runtime;
      const { session, ui, dk } = rt;
      await expectRuntimeBoot(rt);
      const mailbox = deviceProfile(device).adapter?.peer_audio?.main_mailbox;
      if (mailbox === undefined) throw new Error('peer capability has no MAIN mailbox');
      // These are the peer-owned words of PeerAudioWire.
      const sample = () => word(session, mailbox + 0x2c);
      const lane = () => word(session, mailbox + 0x1f4);
      const notes = () => word(session, mailbox + 0x1f8);
      const renderer = () => word(session, mailbox + 0x1fc);
      const tap = { holdMs: 40, until: { drained: true } } as const;
      await ui.tap(1, tap);
      await ui.tap(37, tap);
      await pollEmulated(session, async () => {
        const loads = await dk.loadStates();
        const load = loads[0];
        if (load?.state === 'REFUSED' || load?.state === 'FAILED')
          throw new Error(`packed renderer load failed: ${JSON.stringify(load)}`);
        return renderer();
      }, (n) => n !== 0, {
        emulatedMs: 20_000, message: 'the peer activates the packed renderer',
      });
      await pollEmulated(session, sample, (n) => n !== 0, {
        emulatedMs: 20_000, message: 'the peer publishes the card sample',
      });
      await ui.tap(38, tap);
      expect(await lane()).toBe(0);
      const stock = await captureTrig(session, 'stock');
      await ui.tap(20, tap);
      await ui.tap(20, tap);
      fs.writeFileSync(path.join(session.runDir, "picker-open.png"), await session.framePng());
      for (let i = 0; i < 50; ++i) await ui.tap(30, tap);
      fs.writeFileSync(path.join(session.runDir, "picker-selected.png"), await session.framePng());
      await ui.tap(39, tap);
      fs.writeFileSync(path.join(session.runDir, "picker-confirmed.png"), await session.framePng());
      await pollEmulated(session, lane, (n) => n === 1, {
        emulatedMs: 5000, message: 'the native picker binds digital track 1',
      });

      const before = await notes();
      const peer = await captureTrig(session, 'peer');
      expect(await notes()).toBe(before + 1);
      // Only the packed fixture rectifies the 440 Hz sample into a strong octave.
      expect(band(peer, 880)).toBeGreaterThan(-45);
      expect(band(peer, 880) - band(peer, 440)).toBeGreaterThan(3);

      expect(await dk.unloadAndWait(paths[0]!.name)).toEqual({ result: 0, unloaded: true });
      expect(await renderer()).toBe(0);
      expect(await lane()).toBe(0);
      const restored = await captureTrig(session, 'restored');
      expect(await notes()).toBe(before + 1);
      expect(stock.peak_db).toBeGreaterThan(-55);
      expect(restored.peak_db).toBeGreaterThan(-55);
      expect(Math.abs(restored.peak_db - stock.peak_db)).toBeLessThan(8);
      expect(band(peer, 880) - Math.max(band(stock, 880), band(restored, 880))).toBeGreaterThan(12);
      session.keepDiagnostics();
      await session.expectNoFault('peer picker');
    });
  });
}
