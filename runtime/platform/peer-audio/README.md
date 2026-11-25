# Peer audio transport

`core/peer-audio` is linked only into the opt-in `emulator-peer` and `emulator-peer-rows` patch sets. It is not part of the default device or emulator sets. It does not install a sample browser, SHOT or a new machine row.

MAIN and the audio CPU share a versioned 512-byte mailbox. MAIN submits one tagged command at a time and leaves its fields and payload unchanged until the audio CPU acknowledges that ticket. The receiver runs after the stock audio render call. Its write command fills a spare mono PCM16 bank in peer-private DDR. Publish makes a complete generation available to play. A published or playing bank cannot be overwritten. With no track assigned, the receiver leaves the stock lanes alone.

The two banks each hold 16 seconds at 48 kHz. The mailbox carries up to 224 PCM frames per write. Those are capacity limits, not a target load time. The transport advertises the mailbox and resident store reader through image info tables. Before the stock audio engine delivers its first frame, the mailbox reports busy and the service leaves its load queued. A nonzero, unexpected mailbox version is refused. The [samples service](../../../services/samples/README.md) owns card reads and publication scheduling.

From the repository root, build the module and run the host tests.

```sh
pnpm nx:pilot run patchkit:cli
dist/patchkit/patchkit gen --modules core/peer-audio
dist/patchkit/patchkit build core/peer-audio
pnpm nx:pilot run core/peer-audio:test-host
```

The tests drive the transmitter and receiver, check bank bounds and acknowledgment, and verify that the copied receiver has only position-relative relocations. To link the opt-in preview offline:

```sh
dist/patchkit/patchkit apply --firmware firmware/Syntakt_OS1.42.syx \
  --set emulator-peer --image-only -o out/syntakt-peer-preview.syx
```

This image is a transport preview, not a SHOT install or a hardware release.

In the bounded Syntakt 1.42 emulator check, both images ran the peer's audio interrupts without faults. Only the preview initialized the mailbox. The emulated receiver acknowledged a four-frame PCM write without publishing it, then acknowledged the publish command and made the new bank visible.
