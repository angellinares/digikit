// The sustained probe of a target scenario's `[stimulus]`: a note on Track 1 over MIDI, so the same code drives the emulator (`midi.usb.in`)
// and a device on USB. The channel and the AMP HOLD controller come from the device file (`[midi]`).

import { MidiOut, type MidiSink } from '@digi/dk-session';
import type { MidiMap } from '@digi/devices';
import type { TargetStimulus } from './target-scenario.ts';

/** AMP HOLD of 127 is NOTE: in AHD mode the hold lasts as long as the key is down (finding 115 in docs/FINDINGS.md). */
const HOLD_NOTE = 127;

export interface StimulusPlayer {
  /** The track's AMP envelope, before a capture starts. */
  prepare(): Promise<void>;
  /** Note-on, the gate and note-off, then the rest of `capture_ms` (`pause` is a wait on the target's clock); the note-off is sent when a wait fails too. */
  play(pause: (ms: number) => Promise<unknown>): Promise<void>;
}

export function stimulusPlayer(
  stimulus: TargetStimulus,
  midi: MidiMap | undefined,
  sink: MidiSink | undefined,
): StimulusPlayer {
  const channel = midi?.trackChannels[0];
  if (channel === undefined) throw new Error('This device file has no MIDI track channel for the stimulus.');
  const hold = midi?.params.amp_hold?.cc;
  if (stimulus.hold && hold === undefined) throw new Error('This device file has no AMP HOLD controller.');
  if (!sink) throw new Error('This target has no MIDI output for the stimulus.');
  const out = new MidiOut(sink);
  return {
    async prepare() {
      if (stimulus.hold) await out.cc(channel, hold!, HOLD_NOTE);
    },
    async play(pause) {
      // The note-off is always sent; when both fail, the first error is the one reported.
      let failure: unknown;
      try {
        await out.note(channel, stimulus.note, stimulus.velocity);
        await pause(stimulus.gate_ms);
      } catch (error) {
        failure = error;
      }
      try {
        await out.noteOff(channel, stimulus.note);
      } catch (error) {
        failure ??= error;
      }
      if (failure !== undefined) throw failure;
      await pause(stimulus.capture_ms - stimulus.gate_ms);
    },
  };
}
