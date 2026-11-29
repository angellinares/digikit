import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { trackSetup, withViewObserver, type RuntimeEvents } from '@digi/dk-session';
import { Sample, prepareUpload } from '@digi/dk-session/dksample';
import { buildCard } from '@digi/regression/runtime/card-store.ts';
import { deviceProfile } from '@digi/regression/runtime/device-data.ts';
import { describeOn } from '@digi/regression/runtime/devices.ts';
import { sampleWav } from '@digi/regression/runtime/fixtures.ts';
import { moduleArtifact, moduleStorePath } from '@digi/regression/runtime/module-artifact.ts';
import { liveOptions } from '@digi/regression/runtime/live-options.ts';
import { machineHash, seedSettingsCard } from '@digi/regression/runtime/project-kit.ts';
import { neededServices, portFile, servicePath } from '@digi/regression/runtime/service-files.ts';
import { landOnPage, peerKnobWord, storedKnobWord, viewWatch } from '@digi/regression/runtime/machine-list.ts';
import { pollEmulated } from '@digi/regression/runtime/waits.ts';
import { dynamicRange } from '@digi/regression/runtime/synth.ts';
import { expectRuntimeBoot } from '@digi/regression/runtime-boot.ts';
import { withPatchedSession } from '@digi/regression/patched-session.ts';
import { measure, parseFloatWav } from '../../../../../../packages/sharc-rig-kit/src/pcmpin.ts';
import { MS, emulatorClock, scheduledTurns, repoRoot, waitClock } from '@digi/test-support';
import { afterAll, expect, test } from 'vitest';

// SHOT plays a sample of the digikit store on the Syntakt: the samples service publishes the pool entry to the peer, SHOT's voice renders it,
// and the stock TUNE knob of the track (knob position 0) folds into the pitch like on a stock machine. SHOT is a machine type of the kit like a stock one: the
// debug module's SETUP command chooses it on a track through the firmware's own machine commit (the call the machine list makes), with no menu steps, and the peer
// plays the voice of the machine type each track's frame carries.

const shot = 'digikit/shot';
const debug = 'digikit/debug';
const samplePath = 'peer-fixture';
const sampleHz = 440;
const noteMs = 450;
const SHOT_TRACK = 3;
const SECOND_TRACK = 5;
// SHOT's default SMP word (shot_params.h): the note-on reads the sample index as frame word >> 8.
const shotDefaultSmp = Number(/#define\s+SHOT_D_SMP\s+(\w+)/.exec(
  fs.readFileSync(path.join(repoRoot(), 'modules/machine/digikit/shot/src/shot_params.h'), 'utf8'),
)![1]);
const tap = { holdMs: 40, until: { drained: true } } as const;

describeOn('st', 'SHOT with a digikit store sample on the Syntakt', () => {
  const device = 'st' as const;
  const profile = deviceProfile(device);
  {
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
        // The pool entry that SHOT's SMP default selects (entry 0) holds the store sample.
        seedSettingsCard(card, device, [[`${shot}/pool.0`, Buffer.from(samplePath).toString('hex')]]);
        return card;
      },
    }, 'SHOT with a store sample');

    /** TUNE of the voice that plays `track`: knob position 0 of MAIN's copy of the MAIN-to-peer frame (finding 164: voice v plays track v + 1). */
    const tuneWord = (track: number) => peerKnobWord(handle.runtime, device, track, 0);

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

    /** The run-time machine type of SHOT, from the machines service's assignment while the modules commit, and the SETUP command of the debug module. */
    let shotType = 0;
    let setup: ReturnType<typeof trackSetup>;

    /** Choose SHOT on `track` (1 based) through the firmware's own machine commit; the call returns once the firmware has the type (SETUP_DONE, read back). */
    async function chooseShot(track: number) {
      await setup.setMachine(track - 1, shotType);
      // MAIN slews the working copy of the frame from the previous machine's SMP word toward SHOT's default and adds modulation, so the frame word need not equal
      // the stored word: the first note waits until the frame word selects the sample the default selects (SHOT reads the index as word >> 8).
      const position = profile.modules!.knobs!.param_slots![0]!;
      const frameWord = () => peerKnobWord(handle.runtime, device, track, position);
      await pollEmulated(
        handle.runtime.session,
        async () => ({ frame: await frameWord(), stored: await storedKnobWord(handle.runtime, device, track, position) }),
        (w) => w.frame >> 8 === shotDefaultSmp >> 8,
        { emulatedMs: 5000, message: `the SMP frame word of track ${track} selects the default sample (index ${shotDefaultSmp >> 8})` },
      ).catch(async (e) => {
        throw new Error(`${e.message}; frame word 0x${(await frameWord()).toString(16)}, stored word 0x${(await storedKnobWord(handle.runtime, device, track, position)).toString(16)}`);
      });
    }

    /** One note of SHOT on `track` at the pitch of its TUNE word: a periodic signal, audible, with an onset, and no audio block missing. */
    async function expectShotNote(name: string, track: number) {
      const note = await playNote(name, track);
      const tune = await tuneWord(track);
      const text = `${JSON.stringify(note)} TUNE 0x${tune.toString(16)} expects ${expectedHz(tune).toFixed(2)} Hz`;
      expect(note.hz, `a periodic signal is captured; ${text}`).toBeGreaterThan(20);
      expect(note.peakDb, `level; ${text}`).toBeGreaterThan(-40);
      expect(note.onset, `an onset; ${text}`).toBeGreaterThanOrEqual(0);
      expect(Math.abs(cents(note.hz, expectedHz(tune))), `pitch within 5 cents; ${text}`).toBeLessThan(5);
      await handle.runtime.session.expectNoFault(`SHOT on track ${track}`);
    }

    test('track 3 plays the store sample through SHOT at the pitch of its TUNE word', async () => {
      const rt = handle.runtime;
      const { dk, ui } = rt;
      await expectRuntimeBoot(rt);
      events = await rt.listen({ fromBoot: true });
      // The machines service assigns the type while the modules commit, before the first POOL_LOAD: events.until drops what it skips, so this wait comes first.
      const assigned = await events.until(
        'MACHINE_TYPE_ASSIGNED',
        (e) => ((e.args[0]! >>> 0) & 0xffffff) === machineHash(shot, 'shot'),
        { withinMs: 1000 },
      );
      shotType = assigned.args[1]!;
      expect(shotType, 'the run-time range of the device').toBeGreaterThanOrEqual(dynamicRange(device)[0]);
      // SETUP is refused until the debug module's track watch has its baseline. The device's stock ids run above the first id of the other devices' run-time range, so the first run-time type is its own.
      setup = trackSetup(dk, events, {
        ready: { clock: rt.clock, withinMs: 30_000 },
        runTime: { first: dynamicRange(device)[0], modules: () => dk.modules() },
      });
      // The peer audio path starts with the first transport run.
      await ui.tap('TRIG 1', tap);
      await ui.tap('PLAY', tap);
      await ui.tap('STOP', tap);
      // The samples service publishes the pool entry to the peer's SampleStore and logs the result.
      const load = await events.until('POOL_LOAD', undefined, { withinMs: 20_000 });
      expect(load.args[1]! | 0, 'the peer acknowledged the publication').toBe(0);
      expect(load.args[2], 'the sample was published in full').toBe(4_800);
      // The stock sound of track 1, before SHOT is chosen anywhere.
      stock = await playNote('stock-before', 1);
      expect(stock.peakDb, 'stock track 1 sounds').toBeGreaterThan(-55);

      await chooseShot(SHOT_TRACK);
      await expectShotNote('shot-track3', SHOT_TRACK);
    });

    test('SHOT on a second track plays at its own TUNE word while track 3 keeps playing', async () => {
      await chooseShot(SECOND_TRACK);
      await expectShotNote('shot-track5', SECOND_TRACK);
      await expectShotNote('shot-track3-again', SHOT_TRACK);
    });

    test('the stock TUNE knob of track 3 moves the pitch of SHOT', async () => {
      const rt = handle.runtime;
      const { session, ui } = rt;
      const before = await tuneWord(SHOT_TRACK);
      await ui.tap(`TRIG ${SHOT_TRACK}`, { until: { drained: true } });
      await withViewObserver(rt.dk, events, async (base, generation) => {
        await landOnPage(rt, viewWatch(rt.dk, generation), 'SYN', base);
      });
      // The panel wire (finding 70): the first encoder message after a page change only shows the value, and the stock encoder accelerates by event rate, so one
      // message of a few detents moves nothing: send one message, then a fast burst (the scratch runs: the burst of ten moved TUNE 0x4002 -> 0x42da).
      const turns = scheduledTurns(session, rt.clock);
      await turns.burst('ENC A', 1);
      await turns.burst('ENC A', 10, 4, 20);
      await pollEmulated(session, () => storedKnobWord(rt, device, SHOT_TRACK, 0), (n) => n !== before, {
        emulatedMs: 3000, message: 'the stored TUNE word of track 3 follows ENC A',
      });
      // The frame word glides to the stored one and may carry modulation: the note waits until the frame word has left its old value and holds still (two reads 100 ms of emulated time apart).
      let last = -1;
      const after = await pollEmulated(
        session,
        async () => {
          const now = await tuneWord(SHOT_TRACK);
          const held = now === last && now !== before;
          last = now;
          return held ? now : undefined;
        },
        (w) => w !== undefined,
        { emulatedMs: 5000, intervalMs: 100, message: 'the TUNE frame word of track 3 holds a value other than before' },
      ) as number;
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
  }
});
