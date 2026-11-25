# Syntakt peer-backed machines

## Goal

Run a card-loaded sample machine on Syntakt 1.42 through the stock digital note, peer frame and MAIN mixer path. SHOT is the first client, not a special case in the emulator. The `emulator-peer` image remains opt-in. The existing loader runs the real second ColdFire program and models the shared window, doorbell, interrupt and DMA exchange. The module mailbox extends that guest firmware path and is private to the adapter. See [stock peer and mixer evidence](../findings/136-syntakt-peer-cpu.md) and the [sample transport contract](../../runtime/platform/peer-audio/README.md).

## First slice

- One loaded renderer, one assignable digital lane and one published mono sample. A renderer gets a bounded PCM block and a Q31 lane buffer through the versioned render ABI. No host audio injection, fixed SHOT type, or module access to the mailbox. An unassigned lane keeps its stock renderer.
- Patchkit admits a bounded, position-independent renderer for the ColdFire peer. A manifest and packed record identify the implementation. Check the format and reject a mismatch before admission. The DT2/DN2 SHARC format and dispatch stay unchanged.
- The machine service owns renderer installation and retirement and coordinates the lane claim. The samples service keeps its existing file lease and publication owner. Only an acknowledged renderer and sample generation may become active. A rejected preflight leaves the old owner active. Once retirement starts, give the lane back to stock and wait for the peer before freeing the owner. An in-place renderer swap without reloading MAIN is a later slice.
- SHOT uses the ordinary machine registration and sample pool. Start with playback from a real digital trig. Document which controls the first preview supports and leave unsupported controls out of it.

## Proof and delivery

- Unit tests own format checks, bounds, generation and lane ownership, and cancellation or replacement behaviour. Include a refusal and confirm it leaves stock or the prior valid owner intact.
- An assembly test uses real packed artifacts for the service, renderer and adapter. Use a small independent renderer fixture to prove the interface does not depend on SHOT.
- One bounded emulator acceptance flow selects a real digital track, loads the sample and triggers it using stock input. Capture MAIN's converter output and check the signal against the fixture. Also show stock resumes after releasing the lane. Put Workbench preview artifacts under `out/` only after that proof.

## Status

The verified card-to-peer load is checkpointed in `e630b2d42`. The next checkpoint adds renderer packing, the loader's optional processor lifecycle, and the machine service's upload owner. Host tests and the packed-fixture assembly check passed. The Syntakt card-load regression passed on the rebuilt runtime, and emulator images linked for Syntakt, DT2 and DN2. This is not a playback proof.

The rebase onto main takes the in-place service constructor and native page hooks from #745. Defer multiple lanes, polyphony, general synth or FX renderers, analog tracks, the stock 2 KiB upload investigation and throughput work. No hardware flash or parity claim in this slice.

The opt-in Syntakt row reservation is now exercised by the [native reader check](../findings/160-syntakt-native-rows.md). The next seam is the card-loaded machines provider and native picker. Bind the chosen renderer generation to a digital lane, then prove the sample and a real trig reach the converter. The row proof alone does not make SHOT selectable in Workbench.

The [picker and converter test](../findings/161-syntakt-peer-picker.md) now verifies the generic handoff with an independent packed renderer. It also verifies that retiring the module gives the track back to stock. SHOT has a one-slot peer preview with sample selection in its module settings rather than on SYN. The exact pack produced audible SHOT playback and restored stock after unload with a saved sample. The live chooser also published a sample and made sound, but one run counted an extra note start during capture.
