# Syntakt peer DSP: handover

## Resume here

Branch `syntakt/peer-dsp` in `/private/tmp/digi-wb-recipe-review` (not pushed). Plan: [docs/plans/syntakt-peer-dsp.md](../plans/syntakt-peer-dsp.md). Parked work: `syntakt/shot-store-test-wip` (`3bf2a0858`, the st SHOT store-sample test). Previous handover: `HANDOVER-2026-11-28-syntakt-peer-dsp.md` (its step 1 is done).

Next steps, in order:

1. **Merge `origin/main` into the branch (one merge, not a rebase).** The branch is 97 commits ahead and 349 behind (merge base `8c9672d8c`). A trial merge gives about 40 conflicts: runtime ABI provider (`runtime/core/abi/src/provider*.rs`), `runtime/core/src/rs/src/package/*`, `svc-rt/src/service.rs`, committed `*.dko.json` objects, patchkit `module.rs`/`pack.rs`, `tools/nx/device-literals.baseline.json`, transfer UI, `tests/regression/runtime/card-rig.ts`, `service-reload.device.test.ts`, delete/modify on tb303, introblank and `device-halves.test.ts`, and the clock files (main's `1d9b43c96` moved `steppedClock` into dk-session; re-apply this branch's emulated-time change there). Resolve the runtime ABI conflicts with the runtime session (digitakt2-59). Ask Em where both sides changed a design.
2. **Syntakt `setMachine`** (finding 175, verified against the image). The existing path (`packages/dk-session/src/setup.ts` → debug SETUP → `RealPlatform::set_track_type` → `cf.machine.fn.set_kit`) refuses everything on st today: the `ST` profile (`runtime/core/abi/src/profiles.rs`) has no type ranges and st has no `set_kit` anchor. Stock machines: a `ports/fw/machine.toml` rule for the st wrapper at `0x4000f7be` (cf_func hash, offset 0, len 4) and ST profile values (12 tracks, stock ids 0..44, digital ids 0-7, 36-38, 44 on tracks 1-8). Run-time machines (ids ≥ 45) are refused by the stock permit check and go through the peer picker (finding 170's confirm hook), so the setter needs a peer-picker path for them. Unit and assembly tests first; the device test waits on `SETUP_DONE`.
3. **Finish the st SHOT test** from `syntakt/shot-store-test-wip`: set SHOT on track 3 with `setMachine` (no menu navigation), keep the `POOL_LOAD` wait and the `missing_blocks` check, expect pitch from track 3's TUNE word, turn TUNE per finding 70 (one turn shows the value, the next moves it; wait for the TUNE word, no sleeps), check stock track 1 still plays. Drop the untested `chooseMachine` move into `panel-waits.ts` if the test no longer needs it (voice-path stays as committed).
4. **Device**: add `core/peer-audio` to the Syntakt `device` patch set, preflight the flash fit, then a bench check. Measure the peer's real headroom with the voice host's `counting` on (finding 171).

## Done on this branch (2026-11-28/29)

- Audio gaps fixed, sine complete and in tune on st (finding 174, image claims verified): `bdd5a2483` emulated time at the daemon boundary, `cfa991dfc` peer audio continuity (idle skip no longer passes a due frame deadline, one block per delivered frame, `status.audio.missing_blocks` and `continuity`), `9ecf72cfb` stock TUNE row `0x9e` and `main_frame`, `691159e99` patchkit test, `b98154595`/`bee94b05e` finding 174, `94593fcf0` the real SHOT pack in the voice-host C test, `ab46f581b` lint, `f989bbe67`/`de87b3252` finding 175.
- Default project TUNE on track 1 is `0x407a`; the peer host folds it in by design; voice-path expects pitch from the TUNE word.

## Testing infrastructure (other branches)

- Merged: PR #796 (disk tooling: `lane.sh --prune` sweep and stray cleanup, `--trim-idle`, snapshot store cap `DIGI_SNAPSHOT_MAX_GB`, `clean_runs --runs-days`).
- Ready, not pushed: `nx/narrow-toolchain-keys` in `lanes/pgo-fast` (`e7722055f`..`6cb252dc9`): Rust-pin input instead of whole-file `mise.toml`; fan-out guard (stops above 25 device test files unless `--wide`, runs first); changed files from the merge base; gate suites selected through their emulator build project and keyed on the one built file (proven: key follows the build; the coupled build is byte-reproducible in place). Its gate is step 4 of the order below, after rebasing on 59's gate-ownership change and 4e's `module-build.mjs` change.
- Gate order agreed with Em across sessions: one heavy gate at a time; check no other session's gate runs first. Always run `mise run test:plan` first and stop if it is wider than the change; rebase before a gate (until the merge-base fix lands, a stale base counts main's commits as changed).

## Open items

- `peer-picker` fails with `DK_E_NO_DSP` at the fixture boot; it predates today (its session uses `dsp: 'cold'`).
- `dk-session setup.test.ts` `RUN_TIME_TYPE_FIRST` (45 vs 16) fails on the branch; `device-literals` baseline stale for branch files (`sine/module.toml`, `peer.c`, `keys.test.ts`, machines `project.json`, voice-path); `fmt-check` of `apps/desktop/ui/src/dsp-core.ts`. Review in the branch review.
- The PGO daemon is not byte-reproducible across target dirs (embedded paths); early cutoff for DSP-device tests is a follow-up.
- Profile panel: record the peer core on peer devices (small separate PR). `run_until_pc` (runtime.rs ~1935) runs MAIN without the peer.
- From the earlier handover: unloading a machine a track uses silences every track (product question for Em); page-aligned peer layout patch (not applied); unload-check probe saved at `/private/tmp/claude-501/-Users-em-src-digi-digitakt2/e9250cfb-795a-4f6a-b18c-d0275cbc87fc/scratchpad/unload-check-probe.patch`; peer emulation ~0.3x real time (PGO retrain, measure the ceiling first).
- Choosing a digikit machine on the Syntakt doesn't reset the track's knobs to the machine's defaults (the peer picker bypasses the stock machine change); SHOT then reads a leftover SMP value. Options: (1) the peer applies a machine's defaults per knob until that knob is turned (peer-side, small; the display shows old values until turned), (2) call the stock setter at confirm: obj = FUN_4000f642(kit, t) = kit+0x2d6c+0x14*t, kit = MachineListView+0xb0 (= project+0x130, project 0x4016e9c8()), setter cf.param.fn.set_value 0x40012b6e (obj, code, raw, track, 1, 1, 1), raw in 127<<8 units; open: per-type knob codes come from a boot-built RAM table (0x41ba03c8 vs finding 173's 0x41b9fc0c), the kit type stays the stock one on the Syntakt, and whether the write reaches the stored block/working copy (FUN_40019150 unread); none [V].
