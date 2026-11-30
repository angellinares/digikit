# Workbench firmware identity and setup handover

## Resume here

- Branch `fix/workbench-firmware-identity` in `/private/tmp/digi-wb-recipe-review`. Based on main `59871f84d`. No merge or push was performed. Local `origin/main` was `8c9672d8c` when this handover was written. Recheck before integrating.
- Review the two implementation commits with `git log --oneline 59871f84d..HEAD` and `git diff 59871f84d...HEAD`. Use this worktree, not the primary checkout.
- The separate SHOT worktree `/private/tmp/digi-syntakt-main-port` (`work/syntakt-shot-main`) has existing uncommitted changes. Do not reset or overwrite it. Its `docs/handovers/HANDOVER-2026-11-26-syntakt-sample-sources.md` covers peer playback and sample-transfer follow-ups. It is not part of this branch.

## What changed

Syntakt 1.42 booted after a verified Firmware-page flash, but Transfer refused SHOT before uploading anything. The image could report its device and runtime version while `INFO.fw_id` was null. Patchkit only emitted `fw_id` if some adapter needed an info table. The lean Syntakt `device` patch set had no such adapter entry. Transfer needs the stock firmware fingerprint to select the matching `.dkport`; the displayed OS version and the patch-set name are not substitutes.

- [Patchkit apply](../../packages/patchkit/src/apply.rs) now emits the fingerprint for every resident-runtime image, without changing the existing table layout for images already carrying it. [The regression](../../packages/patchkit/tests/card_guard.rs) reads the emitted table with real ST 1.42 bytes, compares it to the generated port file, and includes a no-runtime control.
- Firmware and Emulator share Patchkit, the [image identity reader](../../packages/patchkit/src/imageid.rs), and [system-package activation](../../packages/workbench-core/src/runtime/activate-system-package.ts). Flash retains the flash cap and MIDI updater. Reload boots directly. Both resolve the appropriate device patch set automatically. The resident runtime is in the image. `digikit/system.dksp` is verified or uploaded and activated after boot. Transfer supplies the separate `.dkport` and module/service dependencies when needed. SHOT is not built into firmware.
- The toolbar shows actual runtime active/off and any pending reload choice. The running patch set is debug information in the tooltip/log, not a setting. A prepatched source without build provenance does not inherit the requested set name. Transfer recovery for the Emulator target is navigation and guidance only, including how to leave a pinned session. Physical targets retain the Flash action.

## Verification already done

- Real Syntakt 1.42 regression reproduced missing identity before the fix and passed after it. Patchkit `card_guard`, `prims`, and CLI tests passed. The builder-only byte comparison left DT2 1.17, DN2 1.12, and ST `device-peer` outputs identical. The ST `device` image passed flash preflight with around 120.6 KiB of container headroom.
- Disposable Syntakt emulator proof used Patchkit's real MIDI RPC flash with the `device` patch set. The flash container and rebooted image matched, `system.dksp` was verified and activated, and the running image returned `fw_id=ded3c59fdb909eb9`. A separately built Reload backend booted the stock image with the `emulator` set and reported the same fingerprint and image ID on this baseline. Both test emulators were shut down. No physical device or user's running Workbench session was touched.
- Desktop and Workbench core host tests, web Transfer Wasm tests, typechecks, native provenance and preparation tests, and the local socket test passed. The latest toolbar-only revision reran 45 focused host tests plus UI typecheck and formatting. Independent review found the now-fixed lean-test fixture, Rust CLI initializers, and pinned recovery wording. The toolbar refinement had a separate clean static review.

## Next session

1. Review the branch against current main, paying particular attention to actual versus requested firmware in the controller, saved sessions, and the post-boot package write guard. Bring it up to date before running the merge gate. No full merge gate was run on the old baseline. Use `mise run test:plan`, then `mise run test` and the affected static checks in `AGENTS.md` before merging.
2. Do a desktop Workbench pass with a disposable card. Open supported stock ST 1.42 via Emulator with Boot with runtime enabled. Verify boot, package activation, and the runtime badge. Flash the same stock input via Firmware with target Emulator and let it finish. Verify Transfer no longer shows the missing-fingerprint refusal. Reopen a supported prepatched file and check its tooltip does not claim a known patch set. There was no live GUI validation on this branch.
3. Bring the verified common fix into the SHOT lane without losing its local changes. Then retest ordinary Transfer installation and playback from Digikit samples on the Syntakt peer-capable image. The 64 stock slots are not part of that playback acceptance. This branch does not add peer support to the hardware patch set or prove hardware playback.

The local worktree links ignored firmware inputs and `out` from the primary checkout. Prefer fresh disposable run directories for smoke tests and never target the live Workbench socket. Do not stage firmware, card images, generated builds, or test WAVs.
