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
import { liveOptions } from '@digi/regression/runtime/live-options.ts';
import { machineHash, seedSettingsCard } from '@digi/regression/runtime/project-kit.ts';
import { neededServices, portFile, servicePath } from '@digi/regression/runtime/service-files.ts';
import { landOnPage, openMachineList, viewWatch } from '@digi/regression/runtime/machine-list.ts';
import { pollEmulated } from '@digi/regression/runtime/waits.ts';
import { expectRuntimeBoot } from '@digi/regression/runtime-boot.ts';
import { withPatchedSession } from '@digi/regression/patched-session.ts';
import { measure, parseFloatWav } from '../../../../../../packages/sharc-rig-kit/src/pcmpin.ts';
import { MS, emulatorClock, repoRoot, waitClock } from '@digi/test-support';
import { afterAll, describe, expect, test } from 'vitest';

// SHOT plays a sample of the digikit store on the Syntakt: the samples service publishes the pool entry to the peer, SHOT's voice renders it,
// and the stock TUNE knob of the track (knob position 0) folds into the pitch like on a stock machine.

const shot = 'digikit/shot';
const debug = 'digikit/debug';
const samplePath = 'peer-fixture';
const sampleHz = 440;
const noteMs = 450;
const selected = selectDevices(['st'] as const);
skipEmptyHalf(selected, 'SHOT with a store sample');
/** The peer-owned word of PeerAudioWire (runtime/platform/peer-audio/src/wire.h): the installed voice types. */
const PEER = { voiceTypes: 0x1f4 } as const;
const SHOT_TRACK = 3;
const tap = { holdMs: 40, until: { drained: true } } as const;

for (const device of selected) {
  const profile = deviceProfile(device);
  describe('SHOT with a digikit store sample on the Syntakt', () => {
    let dir: string | undefined;
    afterAll(() => {
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
      handle.runtime.session.keepDiagnostics();
    });
    const pack = (id: string) => ({ name: moduleStorePath(device, id), file: moduleArtifact(device, id) });
    const shotPack = pack(shot);
    const debugPack = pack(debug);
    const handle = withPatchedSession({
      ...liveOptions(device, { fresh: true }),
      dsp: 'cold',
      async cardImage() {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'peer-store-sample-'));
        const wasm = path.join(repoRoot(), 'apps/web/public/dksample.wasm');
        const sample = await Sample.create(Uint8Array.from(fs.readFileSync(wasm)));
        const native = path.join(dir, 'sample.bin');
        fs.writeFileSync(native, prepareUpload(sample, 'peer-fixture.wav', sampleWav(1)).stored);
        const services = neededServices([shotPack.file, debugPack.file]).map(({ service, moduleId }) => ({
          name: servicePath(service), file: moduleArtifact(device, moduleId),
        }));
        const card = await buildCard(device, {
          dir,
          modules: [portFile(device), ...services, shotPack, debugPack, { name: `samples/${samplePath}`, file: native }],
          selection: [shotPack.name, debugPack.name],
        });
        // The pool entry the SMP knob selects by default (entry 0) holds the store sample.
        seedSettingsCard(card, device, [[`${shot}/pool.0`, Buffer.from(samplePath).toString('hex')]]);
        return card;
      },
    }, 'SHOT with a store sample');

    const mailbox = () => {
      const base = profile.adapter?.peer_audio?.main_mailbox;
      if (base === undefined) throw new Error('the peer capability has no MAIN mailbox');
      return base;
    };

    /** TUNE of the voice that plays `track`: a big-endian halfword of MAIN's copy of the MAIN-to-peer frame (finding 164: voice v plays track v + 1). */
    async function tuneWord(track: number) {
      const pa = profile.adapter!.peer_audio!;
      const frame = profile.modules!.frame!;
      const at = pa.main_frame + 2 * (frame.base + frame.stride * (track - 1));
      return (((await word(handle.runtime.session, (at & ~3) >>> 0)) >>> ((at & 2) ? 0 : 16)) & 0xffff);
    }

    /** The machine type word (index 17) of the voice of `track`, from the same frame. */
    async function typeWord(track: number) {
      const pa = profile.adapter!.peer_audio!;
      const frame = profile.modules!.frame!;
      const at = pa.main_frame + 2 * (frame.base - 1 + frame.stride * (track - 1));
      return (((await word(handle.runtime.session, (at & ~3) >>> 0)) >>> ((at & 2) ? 0 : 16)) & 0xffff);
    }

    const expectedHz = (tune: number) => sampleHz * 2 ** ((tune - profile.adapter!.peer_audio!.tune_center) / (256 * 12));

    async function playNote(name: string, track: number) {
      const { session } = handle.runtime;
      const { client } = session;
      await waitClock(emulatorClock(session), 800); // the tail of an earlier note ends
      const wav = path.join(session.runDir, `${name}.wav`);
      // The clock runs free: a paused run that steps MAIN alone leaves the peer and the converter out of step.
      const missingBefore = (await session.status()).audio?.missing_blocks ?? 0;
      await client.call('pcm.tap', { action: 'capture', path: wav });
      try {
        await client.inputTap(session.key(`TRIG ${track}`), 200 * MS);
        await waitClock(emulatorClock(session), noteMs);
      } finally {
        await client.call('pcm.tap', { action: 'capture_stop' });
      }
      const { audio } = await session.status();
      const missing = (audio?.missing_blocks ?? 0) - missingBefore;
      expect(missing, `${missing} audio blocks missing during ${name}: ${JSON.stringify(audio?.continuity)}`).toBe(0);
      const { samples, rate, channels } = parseFloatWav(fs.readFileSync(wav));
      const { fp } = measure(samples, { rate, channels, windowFrames: 4096 });
      return { hz: fp.periodic?.pitch.hz ?? 0, peakDb: fp.peak_db, onset: fp.onset, wav };
    }

    const cents = (hz: number, expected: number) => 1200 * Math.log2(hz / expected);
    let stock: Awaited<ReturnType<typeof playNote>>;
    let events: RuntimeEvents;

    test('track 3 plays the store sample through SHOT at the pitch of its TUNE word', async () => {
      const rt = handle.runtime;
      const { session, ui } = rt;
      await expectRuntimeBoot(rt);
      events = await rt.listen({ fromBoot: true });
      // The machines service assigns the type while the modules commit, before the first POOL_LOAD: events.until drops what it skips, so this wait comes first.
      const assigned = await events.until(
        'MACHINE_TYPE_ASSIGNED',
        (e) => ((e.args[0]! >>> 0) & 0xffffff) === machineHash(shot, 'shot'),
        { withinMs: 20_000 },
      );
      const shotType = assigned.args[1]!;
      // The peer audio path starts with the first transport run.
      await ui.tap('TRIG 1', tap);
      await ui.tap('PLAY', tap);
      await ui.tap('STOP', tap);
      await pollEmulated(session, () => word(session, mailbox() + PEER.voiceTypes), (n) => n !== 0, {
        emulatedMs: 20_000, message: 'the peer reports the SHOT voice type installed',
      });
      // The samples service publishes the pool entry to the peer's SampleStore and logs the result.
      const load = await events.until('POOL_LOAD', undefined, { withinMs: 20_000 });
      expect(load.args[1]! | 0, 'the peer acknowledged the publication').toBe(0);
      expect(load.args[2], 'the sample was published in full').toBe(4_800);
      // The stock sound of track 1, before SHOT is chosen anywhere.
      stock = await playNote('stock-before', 1);
      expect(stock.peakDb, 'stock track 1 sounds').toBeGreaterThan(-55);

      // Choose SHOT on track 3 in the machine list: the cursor walks to its type, the confirm bar comes up, YES commits and the list closes.
      await withViewObserver(rt.dk, events, async (_initial, generation) => {
        const list = await openMachineList(rt, viewWatch(rt.dk, generation), SHOT_TRACK - 1);
        await list.moveToType(shotType);
        await list.waitConfirm();
        expect(await list.confirm(), 'the list committed the SHOT row').toBe(shotType);
      });
      const change = await events.until('MACHINE_CHANGE', (e) => e.args[0] === SHOT_TRACK - 1 && e.args[2] === shotType, { withinMs: 5000 });
      expect(change.args[0], `the machine choice reached track ${SHOT_TRACK} (zero-based)`).toBe(SHOT_TRACK - 1);

      const note = await playNote('shot-track3', SHOT_TRACK);
      const tune = await tuneWord(SHOT_TRACK);
      const text = `${JSON.stringify(note)} TUNE 0x${tune.toString(16)} expects ${expectedHz(tune).toFixed(2)} Hz; peer voice starts ${await word(session, mailbox() + 0x1f8)}; type words of tracks 1..8 : ${(await Promise.all([1, 2, 3, 4, 5, 6, 7, 8].map(typeWord))).map((n) => n.toString(16)).join(' ')}`;
      expect(note.hz, `a periodic signal is captured; ${text}`).toBeGreaterThan(20);
      expect(note.peakDb, `level; ${text}`).toBeGreaterThan(-40);
      expect(note.onset, `an onset; ${text}`).toBeGreaterThanOrEqual(0);
      expect(Math.abs(cents(note.hz, expectedHz(tune))), `pitch within 5 cents; ${text}`).toBeLessThan(5);
      await session.expectNoFault('SHOT on track 3');
    });

    test('the stock TUNE knob of track 3 moves the pitch of SHOT', async () => {
      const rt = handle.runtime;
      const { session, ui } = rt;
      const before = await tuneWord(SHOT_TRACK);
      await ui.tap(`TRIG ${SHOT_TRACK}`, { until: { drained: true } });
      await withViewObserver(rt.dk, events, async (base, generation) => {
        await landOnPage(rt, viewWatch(rt.dk, generation), 'SYN', base);
      });
      // The panel wire (finding 70): the first encoder message after a page change only shows the value, the next one moves it (delta / 6 positions).
      await ui.turn('ENC A', 1, { until: { drained: true } });
      await ui.turn('ENC A', 12, { until: { drained: true } });
      const after = await pollEmulated(session, () => tuneWord(SHOT_TRACK), (n) => n !== before, {
        emulatedMs: 3000, message: 'the TUNE word of track 3 follows ENC A',
      });
      const note = await playNote('shot-tuned', SHOT_TRACK);
      const text = `${JSON.stringify(note)} TUNE 0x${before.toString(16)} -> 0x${after.toString(16)} expects ${expectedHz(after).toFixed(2)} Hz`;
      expect(Math.abs(cents(note.hz, expectedHz(after))), `pitch within 5 cents; ${text}`).toBeLessThan(5);
      await session.expectNoFault('TUNE of track 3');
    });

    test('stock track 1 still sounds at its usual level with SHOT on track 3', async () => {
      const loaded = await playNote('stock-loaded', 1);
      expect(loaded.peakDb).toBeGreaterThan(-55);
      expect(Math.abs(loaded.peakDb - stock.peakDb), `loaded ${JSON.stringify(loaded)} stock ${JSON.stringify(stock)}`).toBeLessThan(8);
    });
  });
}
