# Syntakt 1.42 peer audio and sample sources

## Resume here

**The next pass is a Workbench upload to Digikit samples on Syntakt.** A WAV uploaded there should appear in SHOT's existing chooser and play from a native trig. Transfer already uploads to the 64 numbered stock slots. Offer the digikit store alongside that stock destination when the target exposes it.

On 2026-11-27, Em deprioritized reading the 64 stock slots from SHOT. Treat stock-slot playback and a two-source on-device chooser as follow-up work. The ColdFire peer audio and digikit-store playback paths already passed. See the [peer machine plan](../plans/syntakt-peer-machines.md) and [Workbench observations](../plans/workbench-syntakt-usability.md).

## Worktree and checkpoint

- Work in `/private/tmp/digi-syntakt-main-port` on `work/syntakt-shot-main`. The primary checkout at `/Users/em/src/digi/digitakt2` is on main.
- On 2026-11-26, the feature branch was at `016a040c8`, seven commits ahead of its common base with `origin/main` and 43 behind. The local `origin/main` ref was `50c101984`. Refresh these facts before integrating.
- The tracked diff contains the peer frame IRQ scheduling fix, default Syntakt emulator recipe, focused tests, and supporting documentation. The Workbench follow-up and this handover are untracked. Preserve the whole diff when moving to another context.
- `814609009` fixed the Syntakt stability clock for safe-mode recovery and isolated the peer-specific row handling. `016a040c8` added the same-image two-renderer regression and recorded an intermittent extra note start.
- The earlier instruction was to commit, sync with main, and run the merge gate after a clean desktop pass. The desktop flow exposed the source gap, so that sequence is still pending. Physical Syntakt playback is a separate bench check. The hardware recipe still contains the previously proven adapters.

## Results to preserve

- The native fast path could run past a pending peer converter interrupt that the single-step path would deliver immediately. The regression first failed on this difference. The fix in [runtime.rs](../../packages/emulator/boot/src/runtime.rs) and [peer.rs](../../packages/emulator/periph/src/peer.rs) makes the batch and idle fast-forward honor a deliverable IRQ. The two-renderer flow passed afterward. The trace did not capture the original duplicate, so the scheduling defect is proven and its connection to that specific earlier duplicate is still an inference.
- Syntakt's normal `emulator` recipe in [syntakt.toml](../../devices/syntakt.toml) includes `core/peer-audio` and `core/rows`. Autopatching the stock SYX prepares the generic peer link and picker hooks. SHOT installs as ordinary card content.
- Default-recipe device tests passed for the independent renderer and SHOT on the same image, one start per tap, and stock audio after retirement. The peer sample-pool test also passed after observing publication of a sample queued at boot. The boot host suite passed 111 tests with one ignored. The focused Patchkit tests, peer peripheral tests, and 28 Workbench host tests passed on this branch.
- The command-line Workbench test uploaded a fresh 440 Hz WAV to the digikit store. The firmware chooser found it from an empty slot and the peer acknowledged all 24,000 frames. One panel trig produced one start. The 440 Hz band was −8.20 dBFS for SHOT and −40.58 dBFS for stock. A default-only selection and restart restored stock at the original −17.45 dBFS peak. The fresh chooser creates menus, so live unload in this flow returned `E_RELOAD_MENUS` and required deselection and restart.
- The actual desktop retest started with a blank private card and the stock SYX. Workbench activated the system package and automatically loaded Debug and Remote. Transfer verified SHOT and its dependencies. The firmware's live apply returned `NO SERVICE`, then its saved-selection restart loaded SHOT. Main already contains `db0b6d119` for live service discovery and `47402b5ed` for boot-only service refusal. Retest after syncing to see which result applies here.
- The desktop Samples tab verified the same WAV in stock slot 1. SHOT's picker remained empty, and a read-only list of `samples/` in the digikit store returned zero entries. A successful stock upload can require a reboot. In the desktop test, the Workbench OLED retained the upload warning after the guest had rebooted and returned to its main screen. Faceplate clicks reached the guest. The Workbench notes record the separate safe-mode and restart feedback issues.
- Mac automation could attach when the desktop was unlocked. The tests used the Emulator target and private cards. The test app is closed. Local evidence, if the temp directories survive, is under `/private/tmp/digi-wb-ui.Frx9qq` for OLED captures and `/private/tmp/digi-wb-smoke.df8tuO` for the WAVs and transfer logs.

## Code entry points for the next implementation

| Boundary | Where to start |
| --- | --- |
| Workbench upload destinations | [samples.ts](../../packages/dk-session/src/samples.ts) opens the existing stock-slot and digikit backends. [slot-samples.ts](../../packages/dk-session/src/slot-samples.ts) owns numbered stock slots. [SamplesMode.tsx](../../apps/desktop/ui/src/samples/SamplesMode.tsx) and its destination/session code drive the desktop UI. Syntakt currently selects `stock-slots` from device data. |
| Firmware chooser | [picker.c](../../sdk/src/sample/picker.c) opens `DK_FILES_SAMPLES`. The [runtime storage route](../../runtime/core/src/rs/src/storage/route.rs) exposes the digikit `samples/` namespace for the current peer-backed implementation. [SHOT's peer client](../../modules/machine/digikit/shot/src/peer/module.c) uses the shared chooser and sample-pool APIs. |
| Shared sample loader | [peer publication](../../services/samples/src/peer/publication.rs) acquires its PCM through a `StoreReader` lease. It owns acknowledgment, bank replacement and cancellation. Both the firmware chooser and this loader already support a file uploaded to the digikit store. |
| Stock playback follow-up | [Syntakt sample storage](../findings/142-syntakt-sample-storage.md) describes the slot layout and Data API. MAIN sends all 64 slots to the peer at boot. For future stock playback support, check the existing PCM lifetime and access path before choosing a shared reference or bounded read. Distinguish a stock slot number from a digikit file path in saved selections. |

Use device capabilities when offering the Workbench destination. Reuse the digikit upload backend and its native sample conversion. The existing SHOT chooser and saved paths already match that store.

## Acceptance and integration

- From the normal Workbench Emulator flow, upload one fresh WAV to Digikit samples. Confirm it appears in SHOT's chooser and capture the expected audio from one native trig after that single upload.
- Check the stock-slot destination in Transfer as an upload regression. It should still list and verify numbered slots. The SHOT playback check for this pass uses the Digikit samples destination.
- Cover destination routing in host tests and use the bounded device flow for behavior that requires real firmware. Preserve the independent-renderer and stock-restoration checks.
- Reuse the focused targets `core/services/machines-tests:test-device--st` and `core/services/samples-tests:test-device--peer-sample-pool--st` with `pnpm nx:pilot run`. The original passing logs are in `out/runs/nx/` under `2026-11-26T02-08-51-902Z-55696.log` and `2026-11-26T02-12-31-226Z-68415.log`. The merge gate and static checks are in [TESTING.md](../TESTING.md) and `AGENTS.md`.
