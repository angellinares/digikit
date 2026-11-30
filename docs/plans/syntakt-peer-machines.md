# Syntakt peer-backed machines

## Goal

Run a card-loaded sample machine on Syntakt 1.42 through the stock digital note, peer frame and MAIN mixer path. SHOT is an ordinary card-installed client, not a firmware feature or a Workbench preset. The goal is to link the Syntakt peer adapter into ordinary autopatch, as DT2 and DN2 do with their different SHARC transport. The separate preview sets are staging lanes, not product choices. The existing loader runs the real second ColdFire program and models the shared window, doorbell, interrupt and DMA exchange. The module mailbox extends that guest firmware path and is private to the adapter. See [stock peer and mixer evidence](../findings/136-syntakt-peer-cpu.md) and the [sample transport contract](../../runtime/platform/peer-audio/README.md).

## First slice

- One loaded renderer, one assignable digital lane and one published mono sample. A renderer gets a bounded PCM block and a Q31 lane buffer through the versioned render ABI. No host audio injection, fixed SHOT type, or module access to the mailbox. An unassigned lane keeps its stock renderer.
- Patchkit admits a bounded, position-independent renderer for the ColdFire peer. A manifest and packed record identify the implementation. Check the format and reject a mismatch before admission. The DT2/DN2 SHARC format and dispatch stay unchanged.
- The machine service owns renderer installation and retirement and coordinates the lane claim. The samples service keeps its existing file lease and publication owner. Only an acknowledged renderer and sample generation may become active. A rejected preflight leaves the old owner active. Once retirement starts, give the lane back to stock and wait for the peer before freeing the owner. An in-place renderer swap without reloading MAIN is a later slice.
- SHOT uses the ordinary machine registration and sample pool. Start with playback from a real digital trig. Document which controls the first preview supports and leave unsupported controls out of it.

## Proof and delivery

- Unit tests own format checks, bounds, generation and lane ownership, and cancellation or replacement behaviour. Include a refusal and confirm it leaves stock or the prior valid owner intact.
- An assembly test uses real packed artifacts for the service, renderer and adapter. Use a small independent renderer fixture to prove the interface does not depend on SHOT.
- One bounded emulator acceptance flow selects a real digital track, loads the sample and triggers it using stock input. Capture MAIN's converter output and check the signal against the fixture. Also show stock resumes after releasing the lane. Put Workbench preview artifacts under `out/` only after that proof.

## Promotion to standard firmware

**Scope.** Promote a bounded digital machine capability, not parity with the SHARC machines. The resident image owns the Syntakt mailbox, renderer dispatch, and native picker hooks. The machines and samples services and content packs stay on the card. Firmware preparation must not name SHOT or install it implicitly. Mono PCM, one lane, and the existing module settings UI are enough for this promotion. Multiple lanes, stereo, full native parameter pages, and live swaps without a restart are separate work.

1. **Prove the idle and active paths on the candidate image.** Boot without a content machine installed, prove the picker and converter still behave as stock, then install the independent fixture, select it, and prove real panel-to-peer-to-converter playback. Unload it and show stock returns. Repeat with SHOT on the same firmware container (a module-selection restart is fine). Keep only one device flow for this boundary. Format refusals, generation races, and ownership belong in unit tests, with one packed service and renderer assembly check.
2. **Make it ordinary emulator autopatch.** Add the proven adapter and rows to the standard Syntakt emulator recipe. Run the acceptance flow through that recipe and check Workbench quick open, Debug/Remote defaults, and ordinary Transfer. A test flash still exercises the upgrade protocol and verifies the image after boot. No SHOT-specific boot profile, no changes to the DT2/DN2 recipes, and no change to the Syntakt hardware default in this step.
3. **Promote hardware separately.** Verify flash preflight, boot/restart, stock digital playback with no module, playback and removal of a card-installed machine, and stock recovery on a physical Syntakt. Promote the device recipe only after those checks. Offline preflight of the candidate image built with flash limits enabled passed on 1.42 (2,007,728 of 2,096,640 container bytes, 8.0 KB boot staging margin). That proves fit, not live hardware behavior.

**Estimate.** Roughly half a day to a day for the emulator work if the existing proof extends cleanly to normal install and boot. High confidence in reaching that gate because the independent renderer already works. Hardware needs a separate bench session once a unit is available. Confidence in the schedule there is lower until the first real peer run, and any hardware-only fault is a separate diagnosis.

## Workbench and runtime standardization

Use the [resident core and system package plan](resident-core-and-system-package.md) as the architecture. The resident image owns recovery, INFO and the firmware-specific platform transport. The system package owns the full loader and menu. Services and SHOT stay on the card. The generated `.dkport` supplies firmware bindings to loaded services and matches the resident image's `fw_id`, not its displayed OS version.

1. Fix the shared image builder on a clean main baseline. Stamp `fw_id` in every resident-runtime image, even if it otherwise needs no info entries. Extend the port-match coverage to the lean Syntakt `device` recipe. This slice does not add peer audio or change any device recipe.
2. On the updated Syntakt branch, share firmware recipe resolution and identity verification across Flash and Reload. Reuse the existing system-package activation helper. Flash preserves the MIDI updater, flash constraints and restart verification. Reload boots directly and keeps developer defaults as a Workbench option. Show the recipe used to build the running image when known. An already-patched SYX with no recorded recipe shows “Prepatched · recipe unknown”, even when Reload requested a specific recipe. Give an emulator-specific recovery action when applicable. Neither path installs SHOT implicitly.
3. Promote peer audio on hardware separately, using the bench checks above. DT2/DN2 keep their SHARC transports and device capabilities. Emulator success does not promote a hardware recipe.

Use host tests for builder and Workbench policy, an assembly check for the image/port-file match and refusal, and a bounded Workbench smoke check only for flash, boot and install integration. Cover matching recipes through both preparation entry points, a prepatched input that bypasses the requested recipe, and a no-runtime control. Review the uncommitted diffs independently before any integration.

## Status

The same-image acceptance boots without a content machine, installs the independent fixture and SHOT through USB, checks the firmware digest across both module-selection restarts, and verifies stock playback after each unload. Both use the same ColdFire transport and native picker. The test runs without a SHARC build and still requires host assembly.

Two issues surfaced before promotion. Syntakt has no SHARC block counter to measure the safe-mode recovery interval. The runtime now uses the configured MAIN timer there, without changing recovery thresholds. Separately, MAIN's fast execution could pass a deliverable peer frame interrupt. A focused test caught the missed interrupt boundary, and the runtime now stops both batching and idle skipping when the IRQ can be taken. The candidate image passed the untraced two-renderer flow after this change. The same acceptance then passed from a stock SYX using the default autopatch recipe, and a separate device test observed the peer acknowledge publication of a sample queued during boot.

The regular Syntakt `emulator` recipe now includes the peer adapter and picker rows. Autopatch consumes the stock SYX and does not install SHOT. The hardware sets and DT2/DN2 recipes are unchanged. Physical peer playback remains a separate bench check.

The verified card-to-peer load is checkpointed in `e630b2d42`. The next checkpoint adds renderer packing, the loader's optional processor lifecycle, and the machine service's upload owner. Host tests and the packed-fixture assembly check passed. The Syntakt card-load regression passed on the rebuilt runtime, and emulator images linked for Syntakt, DT2 and DN2. This is not a playback proof.

The rebase onto main takes the in-place service constructor and native page hooks from #745. Defer multiple lanes, polyphony, general synth or FX renderers, analog tracks, the stock 2 KiB upload investigation and throughput work. No hardware flash or parity claim in this slice.

The opt-in Syntakt row reservation is now exercised by the [native reader check](../findings/169-syntakt-native-rows.md). The next seam is the card-loaded machines provider and native picker. Bind the chosen renderer generation to a digital lane, then prove the sample and a real trig reach the converter. The row proof alone does not make SHOT selectable in Workbench.

The [picker and converter test](../findings/170-syntakt-peer-picker.md) now verifies the generic handoff with an independent packed renderer. It also verifies that retiring the module gives the track back to stock. SHOT has a one-slot peer preview with sample selection in its module settings rather than on SYN. The exact pack produced audible SHOT playback and restored stock after unload with a saved sample. The live chooser also published a sample and made sound, but one run counted an extra note start during capture.
