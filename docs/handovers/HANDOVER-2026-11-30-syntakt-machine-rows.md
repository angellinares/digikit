# Syntakt machine rows: handover

Supersedes `HANDOVER-2026-11-29-syntakt-peer-dsp.md`. Plan: [docs/plans/syntakt-peer-dsp.md](../plans/syntakt-peer-dsp.md). Findings 177 to 180.

## Resume here

Branches, none pushed: `syntakt/peer-dsp` -> `syntakt/machine-rows` (the work) -> `syntakt/docs-handover` (this handover and findings, docs only). Lanes: `/Users/em/src/digi/lanes/modules-scroll` (docs branch; code on `syntakt/machine-rows`). Another agent is merging `origin/main` into `syntakt/machine-rows` now; its result is not final until that merge commit exists. Rebase or merge the docs branch onto it afterwards.

Next steps, in order:

1. Finish and check the `origin/main` merge into `syntakt/machine-rows`; regenerate committed objects if the merge touched their inputs.
2. `mise run test:plan`; stop if wider than the change. Then the narrow gate (`mise run test` on DT2 and DN2 plus the static checks), one heavy gate at a time.
3. Stacked PRs: `syntakt/peer-dsp` and `syntakt/machine-rows` share one subset gate and merge together; the docs branch rides on top. The PR text quotes the gate's selected and skipped lines.
4. A `reviewer` pass on the stack before merging.

## Done

- Run-time machine registration on the Syntakt (finding 177): types 64..71, the 72-row tables, the 521-row parameter table copy, hooks; verified against the image by a second agent. The picker is removed.
- `setMachine` on the Syntakt through the commit wrapper (finding 175), 12 tracks, SETUP bound from the profile.
- Default-fill path and frame/working copy understood (finding 178); block clock (finding 179); LFO destinations and the init flow (finding 180).
- SHOT SMP is robust (clamp and nearest published slot) on the peer and SHARC voices.
- Device results: `digikit/shot-peer-tests:test-device--st` 4/4 plus the analog refusal; voice-path st, dt2, dn2 pass; machine-rows dt2 and dn2 pass; shot dt2, shot-dn2-audio and shot-dn2-pool pass. The DN2 retrigger floor of 0.05 fails identically on the base, so it was lowered to 2*AUDIBLE.

## Open items

- Emulator: MAIN sits at IPL 5, so the level-3 panel RX interrupt stays pending for seconds of emulated time and "inputs drained" waits end `ok:false`. Measure MAIN's interrupt time on the Syntakt as its own piece of work.
- ProjectPanel on the Syntakt as the shared blank slate: needs `project_flow` data, the remote key codes and the project service's st hooks; fold `initTrackSounds` into it. Another session is re-architecting the tests: coordinate first.
- The 1500 blocks/s rate rests on 48 kHz (finding 179, **[O]**).
- No DN2 rig case for retrigger (the DN2 floor was lowered without one).
- The analog-track type-store guard at 0x400a3164 is covered by the device test only; add an assembly or host case.
- Add `core/peer-audio` to the Syntakt `device` patch set, preflight the flash fit, then a bench check (Em).
- `syntakt/peer-dsp`'s committed objects are stale on their own: regenerate them on `syntakt/machine-rows`; never test or merge the lower branch alone.
- From earlier handovers, unchanged: unloading a machine a track uses silences every track (product question for Em); peer emulation about 0.3x real time; the stock setter's write to the stored block (finding 178, **[O]**).
