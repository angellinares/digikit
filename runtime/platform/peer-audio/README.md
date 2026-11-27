# Peer audio transport

`core/peer-audio` is linked into the default `emulator` patch set together with `core/rows`. It is not part of the hardware `device` set. A resident picker bridge can show the machine offered by the separately loaded service. With no service installed, it leaves the stock picker alone.

MAIN and the audio CPU share a versioned 512-byte mailbox. MAIN submits one tagged command at a time and leaves its fields and payload unchanged until the audio CPU acknowledges that ticket. The receiver runs after the stock audio render call. Its write command fills a spare mono PCM16 bank in peer-private DDR. Publish makes a complete generation available to play. A published or playing bank cannot be overwritten. With no track assigned, the receiver leaves the stock lanes alone.

The two banks each hold 16 seconds at 48 kHz. The mailbox carries up to 224 PCM frames per write. Those are capacity limits, not a target load time. The transport advertises the mailbox and resident store reader through image info tables. Before the stock audio engine delivers its first frame, the mailbox reports busy and the service leaves its load queued. A nonzero, unexpected mailbox version is refused. The [samples service](../../../services/samples/README.md) owns card reads and publication scheduling.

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
