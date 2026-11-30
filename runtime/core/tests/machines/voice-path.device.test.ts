import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { MS, deviceIds, emulatorClock, waitClock, type Device, type Session } from '@digi/test-support';
import { trackSetup, withViewObserver, type RuntimeEvents } from '@digi/dk-session';
import { deviceProfile } from '@digi/regression/runtime/device-data.ts';
import { rigDsp, selectDevices, skipEmptyHalf } from '@digi/regression/runtime/devices.ts';
import { word } from '@digi/regression/runtime/guest-access.ts';
import { installWithDebug } from '@digi/regression/runtime/debug-install.ts';
import { moduleArtifact, moduleStorePath } from '@digi/regression/runtime/module-artifact.ts';
import { liveOptions } from '@digi/regression/runtime/live-options.ts';
import { viewWatch } from '@digi/regression/runtime/machine-list.ts';
import { pickSine } from '@digi/regression/runtime/panel-waits.ts';
import { initTrackSounds } from '@digi/regression/runtime/sound-init.ts';
import { machineHash } from '@digi/regression/runtime/project-kit.ts';
import { dynamicRange } from '@digi/regression/runtime/synth.ts';
import { pollEmulated } from '@digi/regression/runtime/waits.ts';
import { expectRuntimeBoot } from '@digi/regression/runtime-boot.ts';
import { withPatchedSession } from '@digi/regression/patched-session.ts';
import { measure, parseFloatWav } from '../../../../packages/sharc-rig-kit/src/pcmpin.ts';

// The voice path of the one fixture machine `test/sine`, end to end on every device: the same three facts on the SHARC devices (the SHARC voice) and on the
// peer-CPU device (the peer voice, mono). The machine is installed on a running card and chosen on track 1: on the SHARC devices with the machine key (FUNC+SRC, by the device's key table),
// on the peer-CPU device with the debug module's SETUP command (`setMachine`, the firmware's own machine commit, no menu steps); the audio is the PCM tap
// of the emulator. The DSP mode follows the capability `dsp` of the device: `sharc` is the coupled SHARC core, `peer` the patched image with the peer CPU running.

const fixture = 'test/sine';
const devices: readonly Device[] = deviceIds();
const selected = selectDevices(devices);
skipEmptyHalf(selected, 'the voice path of test/sine');

/** The peer-owned words of PeerAudioWire (runtime/platform/peer-audio/src/wire.h): the installed voice types (bit n - 1 for type n) and the voices the host has started. */
const PEER = { voiceTypes: 0x1f4, starts: 0x1f8 } as const;
/** The note a trig key plays is the middle C of the machine contract's pitch word. */
const MIDI = 60;
const NOTE_MS = 450;

interface Note {
  hz: number;
  midi: number;
  peakDb: number;
  harmonicsDb: number[];
  wav: string;
  /** Voices the peer host started during the note (0 where no peer host runs). */
  starts: number;
}

for (const device of selected) {
  const profile = deviceProfile(device);
  const peer = profile.capabilities.dsp === 'peer';
  describe(`Voice path of ${fixture} on ${device}`, () => {
    const handle = withPatchedSession(
      { ...liveOptions(device, { fresh: true }), dsp: rigDsp(device, 'sharc') },
      `voice path ${device}`,
    );
    const file = { name: moduleStorePath(device, fixture), artifact: moduleArtifact(device, fixture) };
    let events: RuntimeEvents;
    let stock: Note;
    let type: number | undefined;
    let setup: ReturnType<typeof trackSetup> | undefined;
    let stockTrack = 2;

    const mailbox = () => {
      const base = profile.adapter?.peer_audio?.main_mailbox;
      if (base === undefined) throw new Error('the peer capability has no MAIN mailbox');
      return base;
    };

    /** The instruction count of MAIN: a run that does not move it is a stall, whatever the test was waiting for. */
    async function expectProgress(session: Session, what: string, run: () => Promise<void>) {
      const before = Number((await session.status()).cf.icount);
      await run();
      const after = Number((await session.status()).cf.icount);
      expect(after, `the emulator stalled during ${what}: MAIN icount stayed at ${before}`).toBeGreaterThan(before);
    }

    /** Select `track` (the SHARC devices play the selected track from every trig key; the peer-CPU device has a key per track) and play one note into a PCM capture. */
    async function playNote(name: string, track: number): Promise<Note> {
      const { session, ui } = handle.runtime;
      const { client } = session;
      if (!peer) await ui.tap(`TRIG ${track}`, { until: { drained: true }, held: 'TRK' });
      await waitClock(emulatorClock(session), 800); // the tail of an earlier note (the fixture plays 0.67 s) ends
      const wav = path.join(session.runDir, `${name}.wav`);
      const starts = () => (peer ? word(session, mailbox() + PEER.starts) : Promise.resolve(0));
      const startsBefore = await starts();
      // The clock runs free: a paused run that steps MAIN alone leaves the peer and the converter out of step (blocks of the lane are then missing).
      const missingBefore = (await session.status()).audio?.missing_blocks ?? 0;
      await client.call('pcm.tap', { action: 'capture', path: wav });
      try {
        await expectProgress(session, `the note ${name}`, async () => {
          await client.inputTap(session.key(peer ? `TRIG ${track}` : 'TRIG 1'), 200 * MS);
          await waitClock(emulatorClock(session), NOTE_MS);
        });
      } finally {
        await client.call('pcm.tap', { action: 'capture_stop' });
      }
      if (peer) {
        const { audio } = await session.status();
        const missing = (audio?.missing_blocks ?? 0) - missingBefore;
        expect(
          missing,
          `${missing} audio blocks missing during the note ${name}: ${JSON.stringify(audio?.continuity)}`,
        ).toBe(0);
      }
      const { samples, rate, channels } = parseFloatWav(fs.readFileSync(wav));
      const { fp } = measure(samples, { rate, channels, windowFrames: 4096 });
      return {
        hz: fp.periodic?.pitch.hz ?? 0,
        midi: fp.periodic?.pitch.midi ?? 0,
        peakDb: fp.peak_db,
        harmonicsDb: fp.periodic?.harmonics_db ?? [],
        wav,
        starts: (await starts()) - startsBefore,
      };
    }

    /** Choose the fixture's machine on track 1: the machine list on a SHARC device, the firmware's machine commit (`setMachine`) on the peer-CPU device. */
    async function chooseMachine() {
      if (type === undefined) throw new Error('no type was assigned to the fixture machine');
      const wanted = type;
      if (peer) {
        await setup!.setMachine(0, wanted);
        return;
      }
      await pickSine(handle.runtime, undefined, 16);
      await events.until('MACHINE_CHANGE', (e) => e.args[0] === 0 && e.args[2] === wanted, {
        withinMs: 3000,
      });
    }

    beforeAll(async () => {
      const rt = handle.runtime;
      await expectRuntimeBoot(rt);
      // The stock sound of another track, before anything is installed: what the stock machine plays on this image.
      stockTrack = 2;
      if (peer) {
        // The peer audio path starts with the first transport run: PLAY, STOP.
        const tap = { holdMs: 40, until: { drained: true } } as const;
        await rt.ui.tap('TRIG 1', tap);
        await rt.ui.tap('PLAY', tap);
        await rt.ui.tap('STOP', tap);
      }
      stock = await playNote('stock-before', stockTrack);
      await installWithDebug(rt, fixture);
      events = await rt.listen({ fromBoot: true });
    }, 600_000);

    afterAll(() => {
      handle.runtime.session.keepDiagnostics();
    });

    test('after install and restart the machine is offered in the machine list and takes track 1', async () => {
      const { session, dk } = handle.runtime;
      const assigned = await events.until(
        'MACHINE_TYPE_ASSIGNED',
        (e) => (e.args[0]! >>> 0 & 0xffffff) === machineHash(fixture, 'sine') || e.args[0] === machineHash(fixture, 'sine'),
        { withinMs: 20_000 },
      );
      type = assigned.args[1];
      if (peer) {
        // The voice host reports the type installed once the machines service has installed the voice over VOICE_WRITE and VOICE_INSTALL.
        await pollEmulated(session, () => word(session, mailbox() + PEER.voiceTypes), (n) => n !== 0, {
          emulatedMs: 20_000,
          message: 'the peer voice host reports the fixture voice type installed',
        });
        // SETUP is refused until the debug module's track watch has its baseline. The device's stock ids run above the first id of the other devices' run-time range: its own first is given.
        setup = trackSetup(dk, events, {
          ready: { clock: handle.runtime.clock, withinMs: 30_000 },
          runTime: { first: dynamicRange(device)[0], modules: () => dk.modules() },
        });
        // A known starting sound on track 1 (the stock INIT TRACK SOUND, so no LFO of the factory project reaches the fixture's track); the machine commit below follows it.
        await withViewObserver(dk, events, async (base, generation) => {
          await initTrackSounds(handle.runtime, device, viewWatch(dk, generation), base, [1]);
        });
      }
      await chooseMachine();
      await session.expectNoFault('machine choice');
    });

    test('a trig on the fixture machine plays a sine at the note pitch and the fixed level', async () => {
      const note = await playNote('fixture', 1);
      const text = JSON.stringify(note);
      if (peer) expect(note.starts, `the peer host started the voice (the emulator can count a double start, finding 170) ${text}`).toBeGreaterThanOrEqual(1);
      expect(note.hz, `a periodic signal is captured ${text}`).toBeGreaterThan(20);
      let expectedHz = 440 * 2 ** ((MIDI - 69) / 12);
      let tuneText = '';
      if (peer) {
        // The peer host folds the track's TUNE word into the pitch; the default project holds it off centre. Voice 0 plays track 1; the word is a big-endian halfword of MAIN's frame.
        const pa = profile.adapter!.peer_audio!;
        const frame = profile.modules!.frame!;
        const at = pa.main_frame + 2 * frame.base;
        const tune = ((await word(handle.runtime.session, (at & ~3) >>> 0)) >>> ((at & 2) ? 0 : 16)) & 0xffff;
        expectedHz = 261.6256 * 2 ** ((tune - pa.tune_center) / (256 * 12));
        tuneText = ` TUNE 0x${tune.toString(16)} expects ${expectedHz.toFixed(2)} Hz;`;
      }
      const cents = 1200 * Math.log2(note.hz / expectedHz);
      expect(Math.abs(cents), `pitch within 5 cents of midi ${MIDI};${tuneText} ${text}`).toBeLessThan(5);
      expect(note.peakDb, `level; ${text}`).toBeGreaterThan(-40);
      expect(note.peakDb, `level; ${text}`).toBeLessThan(0);
      // a sine: every harmonic far below the fundamental
      expect(Math.max(...note.harmonicsDb), `harmonics; ${text}`).toBeLessThan(-30);
    });

    test('a stock machine on another track plays as before with the fixture loaded and after it is unloaded', async () => {
      const { session, dk } = handle.runtime;
      const loaded = await playNote('stock-loaded', stockTrack);
      expect(Math.abs(loaded.peakDb - stock.peakDb), `loaded ${JSON.stringify(loaded)} stock ${JSON.stringify(stock)}`).toBeLessThan(8);
      // Put track 1 back on a stock machine before the unload: a track left on an unloaded type silences the engine.
      if (peer) await setup!.setMachine(0, 0);
      else {
        await handle.runtime.ui.tap('TRIG 1', { until: { drained: true }, held: 'TRK' });
        await pickSine(handle.runtime, 0, 16);
      }
      expect(await dk.unloadAndWait(file.name)).toEqual({ result: 0, unloaded: true });
      const after = await playNote('stock-unloaded', stockTrack);
      expect(Math.abs(after.peakDb - stock.peakDb), `after ${JSON.stringify(after)} stock ${JSON.stringify(stock)}`).toBeLessThan(8);
      await session.expectNoFault('stock after unload');
    });
  });
}
