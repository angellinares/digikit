import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withViewObserver, type RuntimeEvents } from '@digi/dk-session';
import { Sample, prepareUpload } from '@digi/dk-session/dksample';
import { buildCard } from '@digi/regression/runtime/card-store.ts';
import { deviceProfile } from '@digi/regression/runtime/device-data.ts';
import { describeOn } from '@digi/regression/runtime/devices.ts';
import { sampleWav } from '@digi/regression/runtime/fixtures.ts';
import { rpc, word } from '@digi/regression/runtime/guest-access.ts';
import { moduleArtifact, moduleStorePath } from '@digi/regression/runtime/module-artifact.ts';
import { liveOptions } from '@digi/regression/runtime/live-options.ts';
import { machineHash, seedSettingsCard } from '@digi/regression/runtime/project-kit.ts';
import { neededServices, portFile, servicePath } from '@digi/regression/runtime/service-files.ts';
import { landOnPage, openMachineList, peerKnobWord, viewWatch, waitPeerBind, waitPeerSlot } from '@digi/regression/runtime/machine-list.ts';
import { pollEmulated } from '@digi/regression/runtime/waits.ts';
import { expectRuntimeBoot } from '@digi/regression/runtime-boot.ts';
import { withPatchedSession } from '@digi/regression/patched-session.ts';
import { measure, parseFloatWav } from '../../../../../../packages/sharc-rig-kit/src/pcmpin.ts';
import { MS, emulatorClock, scheduledTurns, repoRoot, waitClock } from '@digi/test-support';
import { afterAll, expect, test } from 'vitest';

// SHOT plays a sample of the digikit store on the Syntakt: the samples service publishes the pool entry to the peer, SHOT's voice renders it,
// and the stock TUNE knob of the track (knob position 0) folds into the pitch like on a stock machine.

const shot = 'digikit/shot';
const debug = 'digikit/debug';
const samplePath = 'peer-fixture';
const sampleHz = 440;
const noteMs = 450;
const SHOT_TRACK = 3;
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
        // The pool entry that SHOT's SMP default selects (entry 0) holds the store sample: MAIN stores the defaults of a newly chosen SHOT in the track (DKPV 3).
        seedSettingsCard(card, device, [[`${shot}/pool.0`, Buffer.from(samplePath).toString('hex')]]);
        return card;
      },
    }, 'SHOT with a store sample');

    const mailbox = () => {
      const base = profile.adapter?.peer_audio?.main_mailbox;
      if (base === undefined) throw new Error('the peer capability has no MAIN mailbox');
      return base;
    };

    /** TUNE of the voice that plays `track`: knob position 0 of MAIN's copy of the MAIN-to-peer frame (finding 164: voice v plays track v + 1). */
    const tuneWord = (track: number) => peerKnobWord(handle.runtime, device, track, 0);

    /** The machine type word (index 17) of the voice of `track`, from the same frame. */
    async function typeWord(track: number) {
      const pa = profile.adapter!.peer_audio!;
      const frame = profile.modules!.frame!;
      const at = pa.main_frame + 2 * (frame.base - 1 + frame.stride * (track - 1));
      return (((await word(handle.runtime.session, (at & ~3) >>> 0)) >>> ((at & 2) ? 0 : 16)) & 0xffff);
    }

    const expectedHz = (tune: number) => sampleHz * 2 ** ((tune - profile.adapter!.peer_audio!.tune_center) / (256 * 12));

    /** Bytes of the peer's private memory (SDRAM, SRAM) as hex. */
    const peerHex = async (addr: number, len: number) =>
      (await rpc<{ hex: string }>(handle.runtime.session, 'mem.peer.peek', { addr, len })).hex;

    /**
     * SMP of SHOT's track, the three places it lives (the failure text of a silent note shows which one moved): the stored parameter of the track (the block MAIN builds the frame from, which
     * the firmware's setter cf.param.fn.set_stored writes: 0x800021b0 + 0x1c + 2 * index + 0x8e * track0), MAIN's copy of the frame (what the peer is sent) and the peer's copy of it.
     */
    async function smpWords(track: number) {
      const session = handle.runtime.session;
      const frame = profile.modules!.frame!;
      const first = profile.modules?.knobs?.param_slots?.[0] ?? 1; // knob position of parameter 0 (SMP)
      const index = frame.mirror_base + first + frame.gap * Math.floor(first / frame.group);
      const half = async (at: number) => (((await word(session, (at & ~3) >>> 0)) >>> ((at & 2) ? 0 : 16)) & 0xffff).toString(16);
      const pa = profile.adapter!.peer_audio!;
      const peerAt = pa.stock_frame + 2 * (frame.base + frame.stride * (track - 1) + first + frame.gap * Math.floor(first / frame.group));
      return {
        stored: await half(0x800021b0 + 0x1c + 2 * index + 0x8e * (track - 1)),
        mainFrame: (await peerKnobWord(handle.runtime, device, track, first)).toString(16),
        peerFrame: (await peerHex(peerAt, 2)),
      };
    }

    /**
     * What decides whether the voice host of the peer plays `track0` (0 based): its copy of the stock frame (knob halfwords, note, velocity, masks), the host state of the voice
     * (bound_mask, bound[], then running/gate/block of voice[track0], offsets from PeerAudioState in runtime/platform/peer-audio/src/peer) and the lanes.
     */
    async function peerSnapshot(track0: number) {
      const host = profile.adapter!.peer_audio!.state_base + 20; // PeerAudioState: ready, PeerRenderer (16 bytes), then PeerVoiceHost
      const voice = host + 24 + 12 * track0; // PeerVoice: running, gate, block
      const lane = (n: number) => peerHex(0x8000_3840 + 0x80 * n, 0x80);
      return {
        knobs: await peerHex(0x8000_8028, 20),
        noteVelocityMasks: await peerHex(0x8000_8150, 0x40),
        hostHead: await peerHex(host, 24),
        voice: await peerHex(voice, 12),
        lane0: await lane(0),
        lane: await lane(track0),
      };
    }

    async function playNote(name: string, track: number, during?: () => Promise<unknown>) {
      const { session } = handle.runtime;
      const { client } = session;
      await waitClock(emulatorClock(session), 800); // the tail of an earlier note ends
      const wav = path.join(session.runDir, `${name}.wav`);
      // The clock runs free: a paused run that steps MAIN alone leaves the peer and the converter out of step.
      let probe: unknown;
      const missingBefore = (await session.status()).audio?.missing_blocks ?? 0;
      await client.call('pcm.tap', { action: 'capture', path: wav });
      try {
        await client.inputTap(session.key(`TRIG ${track}`), 200 * MS);
        probe = await during?.();
        await waitClock(emulatorClock(session), noteMs);
      } finally {
        await client.call('pcm.tap', { action: 'capture_stop' });
      }
      const { audio } = await session.status();
      const missing = (audio?.missing_blocks ?? 0) - missingBefore;
      expect(missing, `${missing} audio blocks missing during ${name}: ${JSON.stringify(audio?.continuity)}`).toBe(0);
      const { samples, rate, channels } = parseFloatWav(fs.readFileSync(wav));
      const { fp } = measure(samples, { rate, channels, windowFrames: 4096 });
      return { hz: fp.periodic?.pitch.hz ?? 0, peakDb: fp.peak_db, onset: fp.onset, wav, probe };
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
      await events.until(
        'MACHINE_TYPE_ASSIGNED',
        (e) => ((e.args[0]! >>> 0) & 0xffffff) === machineHash(shot, 'shot'),
        { withinMs: 1000 },
      );
      // The peer audio path starts with the first transport run.
      await ui.tap('TRIG 1', tap);
      await ui.tap('PLAY', tap);
      await ui.tap('STOP', tap);
      // The peer's voice commands name its slot of the SHOT voice, not the run-time type.
      const shotSlot = await waitPeerSlot(rt, mailbox(), 0);
      // The samples service publishes the pool entry to the peer's SampleStore and logs the result.
      const load = await events.until('POOL_LOAD', undefined, { withinMs: 20_000 });
      expect(load.args[1]! | 0, 'the peer acknowledged the publication').toBe(0);
      expect(load.args[2], 'the sample was published in full').toBe(4_800);
      // The stock sound of track 1, before SHOT is chosen anywhere.
      stock = await playNote('stock-before', 1);
      expect(stock.peakDb, 'stock track 1 sounds').toBeGreaterThan(-55);

      // Choose SHOT on track 3 in the machine list: the cursor walks down to the appended digikit row, YES picks it and the list closes.
      await withViewObserver(rt.dk, events, async (_initial, generation) => {
        const list = await openMachineList(rt, viewWatch(rt.dk, generation), SHOT_TRACK - 1);
        await list.moveToRuntimeRow();
        await list.confirm();
      });
      // The digikit row binds the lane without a stock machine change: the peer answers VOICE_BIND of SHOT on track 3.
      await waitPeerBind(rt, mailbox(), shotSlot, SHOT_TRACK - 1);

      const atBind = { ...(await peerSnapshot(SHOT_TRACK - 1)), smp: await smpWords(SHOT_TRACK) };
      const runningAt = profile.adapter!.peer_audio!.state_base + 20 + 24 + 12 * (SHOT_TRACK - 1);
      const note = await playNote('shot-track3', SHOT_TRACK, async () => {
        // The first block the voice host renders for the note: its `running` word is set.
        await pollEmulated(session, async () => (await peerHex(runningAt, 4)) !== '00000000', Boolean, { emulatedMs: 300, message: 'the voice of track 3 starts' }).catch(() => undefined); // a voice that never starts is the finding: snapshot anyway
        return { ...(await peerSnapshot(SHOT_TRACK - 1)), smp: await smpWords(SHOT_TRACK) };
      });
      const tune = await tuneWord(SHOT_TRACK);
      const text = `bind ${JSON.stringify(atBind)} note ${JSON.stringify(note.probe)} ${JSON.stringify({ ...note, probe: undefined })} TUNE 0x${tune.toString(16)} expects ${expectedHz(tune).toFixed(2)} Hz; peer voice starts ${await word(session, mailbox() + 0x1f8)}; type words of tracks 1..8 : ${(await Promise.all([1, 2, 3, 4, 5, 6, 7, 8].map(typeWord))).map((n) => n.toString(16)).join(' ')}`;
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
      // The panel wire (finding 70): the first encoder message after a page change only shows the value, and the stock encoder accelerates by event rate, so one
      // message of a few detents moves nothing: send one message, then a fast burst (the scratch runs: the burst of ten moved TUNE 0x4002 -> 0x42da).
      const turns = scheduledTurns(session, rt.clock);
      await turns.burst('ENC A', 1);
      await turns.burst('ENC A', 10, 4, 20);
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
  }
});
