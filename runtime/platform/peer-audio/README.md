# Peer audio transport

`core/peer-audio` is linked into the default `emulator` patch set together with `core/rows`. It is not part of the hardware `device` set. A resident picker bridge can show the machine offered by the separately loaded service. With no service installed, it leaves the stock picker alone.

MAIN and the audio CPU share a versioned 512-byte mailbox (wire version 4). MAIN submits one tagged command at a time and leaves its fields and payload unchanged until the audio CPU acknowledges that ticket. The receiver runs after the stock audio render call. Its write command fills a spare mono PCM16 bank in peer-private DDR. Publish makes a complete generation available to a voice. A published bank cannot be overwritten. The receiver no longer plays a bank itself: the voice host below plays voices.

The two banks each hold 15.6 seconds at 48 kHz. The mailbox carries up to 224 PCM frames per write. Those are capacity limits, not a target load time. The transport advertises the mailbox and resident store reader through image info tables. Before the stock audio engine delivers its first frame, the mailbox reports busy and the service leaves its load queued. A nonzero, unexpected mailbox version is refused. The [samples service](../../../services/samples/README.md) owns card reads and publication scheduling.

From the repository root, build the module and run the host tests.

```sh
pnpm nx:pilot run patchkit:cli
dist/patchkit/patchkit gen --modules core/peer-audio
dist/patchkit/patchkit build core/peer-audio
pnpm nx:pilot run core/peer-audio:test-host
```

The tests drive the transmitter and receiver, check bank bounds and acknowledgment, and verify that the copied receiver has only position-relative relocations. To build the same image as normal emulator autopatch offline:

```sh
dist/patchkit/patchkit apply --firmware firmware/Syntakt_OS1.42.syx \
  --set emulator --image-only -o out/syntakt-emulator.syx
```

This image does not install a content machine and is not a hardware release.

In the bounded Syntakt 1.42 emulator check, both images ran the peer's audio interrupts without faults. Only the image with the transport initialized the mailbox. The emulated receiver acknowledged a four-frame PCM write without publishing it, then acknowledged the publish command and made the new bank visible.

The [picker and converter test](../../../docs/findings/161-syntakt-peer-picker.md) covers the card-loaded machines service in the rows image. It selects one digital track, triggers a note via the panel and verifies stock playback after module unload.

## Voice host

The receiver is also the peer side of the machine voice host (`src/peer/host.c`, with the commands in `src/wire.h`). It plays digikit machines of the SDK contract (`dk_machine_desc`, `note_on`, `render` of `<dk/gen/machine.h>`, C compiled for the ColdFire) on the digital tracks that MAIN has bound to an installed voice type. A track bound to a type plays the voice and nothing else; every other track keeps the stock sound.

- Input: after the stock render, the host reads the peer's copy of the stock MAIN-to-peer frame (`PeerFrame`, declared in `ports/fw/peer.toml`, address `stock_frame` of `[adapter.peer_audio]` in the device file, finding 164). A set bit of the start mask clears `state_clear_bytes` of the voice state and calls `note_on`; the release mask lowers `gate`; the kill mask ends the voice. Every frame calls `render` and writes the track's lane (32 words of Q31). A voice ends when `render` returns `DK_DONE`.
- `dk_voice_in`: `pitch` is the frame's note (Q16) as semitones << 8 plus the TUNE word (1/256 semitone around 0x4000; digikit parameter 0 is the TUNE knob of this device), `velocity` the frame's event velocity (already 0 .. 127 << 8), `block`, `track`, `gate`. The voice is mono (`out_r` is null; a stereo machine is refused at install).
- Parameters: parameter n is the frame halfword that `[modules.frame]` gives knob n (1, 2, 3, 4, 5, 6, 8, 9 of the track's ten halfwords). MAIN sends halfword 5 as `0x7f00 - value` except for the machine types in `knob_invert_skip`, so the host turns it back. Each value is clamped to the machine's declared range, passed at install. The constants are generated into `build/gen/layout.h`, not written in the source.
- Guard, as in `core/dsp-voice`: a block with a sample that is not finite or above 8.0 in magnitude, or a failed `note_on` or `render`, is a fault: the block is silent and the voice ends. A type with 8 faults in 1500 frames is silent until it is installed again. The fault counts are in the statistics block.
- Counters: `VOICE_COUNT` switches counting on or off. While it is on, each call of `note_on` and `render` is timed with the peer timer (`timer` of `[adapter.peer_audio]`, provisional until read on hardware) and the statistics block in the link window (`PeerAudioStats`, MAIN reads it at `main_stats`) holds, per type, the calls, the sum and the maximum per call and per frame, the frames above a threshold and the faults. Off, a frame costs one test of the flag.
- Payload: the voice arrives as the packed section of `patchkit pack` (`peer.voice`, header in `src/peer/payload.h`, packer in `packages/patchkit/src/peer_voice.rs`), is staged in chunks and checked at install. All sections of the code are position independent: the receiver copies the section to peer DDR and runs it there.

The host tests (`pnpm nx:pilot run core/peer-audio:test-host`) run the packed fixture voice (`tests/fixtures/modules/peer-voice`) natively through the host.
