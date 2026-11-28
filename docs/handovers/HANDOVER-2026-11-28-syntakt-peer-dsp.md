# Syntakt peer DSP and SHOT: handover

## Resume here

Branch `syntakt/peer-dsp` in `/private/tmp/digi-wb-recipe-review` (not pushed). Design and decisions: `/Users/em/src/digi/digikit-PLAN-syntakt-peer-dsp.md` (move to `docs/plans/` before the PR). Goal: SHOT plays on Syntakt with a sample from the digikit store, in the emulator (slow is fine, no audio gaps) and on the device.

Next steps, in order:

1. **Audio gaps on Syntakt (emulator).** The sine fixture suite (`runtime/core/tests/machines/voice-path.device.test.ts`, st half) captures only about 235 ms of 450 ms, with jumps at 32-sample block edges, and reads about 269 Hz for 261.6 Hz. Capture is in emulated time, so slowness alone must not drop blocks. Decide whether the peer skips frames (`runtime/platform/peer-audio/src/peer/frame.c`, `host_body.h`; the peer IRQ fast-path fix in `packages/emulator/boot/src/runtime.rs` and `periph/src/peer.rs`) or the PCM tap loses blocks (`packages/emulator/coupled/src/audio_out.rs`, pcm.tap). Done when the st sine is complete and in tune.
2. **SHOT with a digikit-store sample, end to end (emulator).** Workbench: Transfer > Samples > digikit Sample Pool (commit `dfd2ca185`), pick it with SMP, trig: right pitch and level, no gaps. Add one st device test for it.
3. **Device.** Add `core/peer-audio` to the Syntakt `device` patch set (`devices/syntakt.toml [patch_sets]`), check flash fit (preflight), then a bench check: boot, stock audio, SHOT with a store sample. Hardware only after 1 and 2 pass.

## State (all committed on the branch)

- Architecture: module, service, platform host. SDK host APIs `sdk/include/dk/host/{dsp_host,voice_host,sample_store}.h` (`dkrt_sdk`), one `dsp_host` info table per device with nullable parts. `core/peer-audio` is the peer host (voice host on the peer, MAIN-side VoiceHost and SampleStore, wire v6, DKPV v2 payload). Syntakt `dsp = "peer"`; TUNE is the tune slot; params 0..6 map to SYN knobs 19..23, 25, 26.
- SHOT: one ColdFire part for all devices, `src/voice/dsp/shot.s` (SHARC) and `src/voice/peer/shot.c` (peer), objects chosen by `requires = { dsp = ... }`. `[uses.st]` measured by hand (`ca012004d`): installs and is offered on st.
- Samples service: one backing per device; the peer backing uses SampleStore keyed by owner (record + 1).
- Machines service: only the lane's peer adapter (`services/machines/src/peer_renderer*` and lane-added `cfg(peer-audio)` lines) changed, by agreement with the runtime session (digitakt2-59), whose "DSP through hosts" work replaces it later.
- Workbench fixes: Syntakt FUNC = wire 18, TRK = 17 (proved by a headless probe); panel key codes come from `devices/<device>-leds.toml` for the faceplate and the test harness; the FUNC latch follows the current panel; checkbox reads "DSP" on every device; one playback setting for SHARC and peer (`9fdf0b1b4`, no `DIGI_EMU_PEER_AUDIO`); the boot cache is skipped when the DSP is on for a peer device (`ceb0269f3`, was the 0.00x stall).
- Tests: sine fixture `tests/fixtures/modules/sine` with SHARC and peer voices; shared device suite on dt2, dn2, st. dt2/dn2 pass all three facts; st passes install and offer, fails the audio fact (step 1).

## Open items

- Product question for Em: unloading a machine a track still uses silences every track (seen on DT2/DN2); not compared with main.
- Peer emulation speed about 0.3x real time (lane the same). PGO retrain with the peer and native kernels for the peer's clear loop and mac ops; measure the ceiling first.
- Startup: every `mise run workbench` relinks the app (Nx rewrites `ui/dist`, cargo sees new mtimes); fix: copy outputs only when content changed.
- Not yet run on the branch: the full gate (`mise run test:plan`, `mise run test`, static checks) and one review of the whole branch. A dk-session `setup.test.ts` failure on `RUN_TIME_TYPE_FIRST` was reported; check it.
- Old device tests (SHOT, peer-picker, peer-sample-pool) to review for deletion against the sine suite (adversarial review first).
- Saved patch, not applied: `/private/tmp/claude-501/-Users-em-src-digi-digitakt2/68872b79-55e3-4e7d-a862-2dce57c6f7c5/scratchpad/peer-layout-pages.patch` (page-aligned peer layout; not the stall cause; hygiene once voices run).
- Disposable worktrees to remove when done: `git -C /Users/em/src/digi/digitakt2 worktree remove --force /private/tmp/digi-st-bisect` and `/private/tmp/digi-unload-check`.

## Testing it yourself (emulator)

`cd /private/tmp/digi-wb-recipe-review && mise run workbench`; load `firmware/Syntakt_OS1.42.syx` with Runtime and DSP on; Transfer: install `shot`, Restart; FUNC (click once), then SYN: SHOT is in the list. Expect about 0.3x and choppy sound until step 1 is done.
