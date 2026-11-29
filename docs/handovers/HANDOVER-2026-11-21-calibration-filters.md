# Handover 2026-11-21: calibration finish, then the resonator bank filter

## Goal (Em)

1. Finish calibration: a real dk.calibration/1 file from device + emulator, loaded in the workbench Calibration tab so the Profile tab shows estimated device cycles for emulator runs.
2. Then continue the resonator bank filter machine (new window).

## Merged since 2026-11-20 (main)

- #652 P8d DSP stats.
- #654 filter anchors.
- #656 calibration runs (MidiOut, step files, profiles, runner, DSP_SWEEP, Profile pane section, runtime 0.10.3).
- #659 agent rules (AGENTS.md "Sub-agents and reports", .claude/agents incl. lane-worker).
- #660 compact nx output, tools/nx/failures.mjs, agent_guard log rule.
- #661 Calibration tab and active calibration estimate column.
- #662 SETUP command (debug module 0x0a, SETUP_DONE log 49, runtime 0.10.4; runner setup steps; untilModulesActive; DT2 launcher snapshot fix).
- #663 pane skips modules not built for the device.
- #665 already-stable boot proceeds, pane phase text.
- #667 known state (used tracks go to stock machine type 0 before the run, nothing restored).
- PGO retrained 2026-11-20 23:35-23:54 (19 min, lane sdk-fixtures at main).

## Device data (DN2 1.12, fw 7e5b8a733d4ab1fd), in firmware/ (ignored)

- calibration-light-dev.captures.json and calibration-heavy-dev.captures.json: stock max block light about 249k cycles (37 %), heavy about 420k (63 %), repeatable within 0.2 %.
- calibration-modules-dev.captures.json (partial: stock + analog): analog 1 call per block, mean 5,723 cycles per call, max 6,811. Emulator analog 4,642 insn per call (constant), so factor 1.23 mean, 1.47 worst.

## Investigation results (record as a finding, not yet written)

1. --emu capture windows were wall time (emu-clock.ts pause). Fix in progress (below). The emulator itself is locked at 1500 blocks per emulated second.
2. The emulator stock engine does the same instructions in light and heavy (about 337k per block). The device stock figure covers a different interval and rises +68 % (likely memory/cache stalls). Stock load comes from the device, not the emulator.
3. Emulator DTIM0 = 1 tick per ColdFire instruction (packages/emulator/machine/src/board.rs ~1376). Device/emulator span ratio is 4-7x per owner, so ColdFire factors are per owner and informational.
4. The module DSP factor is the key number (module code; instruction counts are exact on the emulator).

## Open branches

- docs-plans lane: fix/emu-clock-pause. Calibration capture windows wait in emulated time (7,601 blocks per 5 s capture). Being narrowed so the shared device-test clock stays as on main (a version that changed it for all tests made needs--dn2 run >15 min). Then PR.
- t1-ab-main lane: test/cal-kernels (a45682435+). Module tests/fixtures/modules/cal-kernels with five kernels (alu 20,059, dm 19,968, mem 19,253, branch 20,054, mix 19,964 insn per render; rig-exact), `kernels` profile, `module#n` setup syntax, case-level teardown. Being fixed: one voice per kernel machine (calls were 2.4-12 per block); keep machine conformance (remove MACHINE_SKIP). Open: mem mean is 18 insn below the rig.
- sdk-design lane: e7/e7a-service (E7a ColdFire filter hooks, reviewed; runtime 0.10.3 there, needs rebase to the next version) and e7/e7b-dsp (filter contract dk_filter.inc, slots filter_coef/filter_proc, five extra anchors, a finding numbered 152). Findings 151 (E7a) and 152 (E7b) clash with main's Syntakt 151-154: renumber at rebase.

## Next steps: calibration

1. Merge fix/emu-clock-pause and test/cal-kernels (each with Em's OK; host checks; `test:changed`).
2. Em: run the workbench in lane /Users/em/src/digi/lanes/sdk-fixtures (move it to origin/main first; `mise run workbench`). Reflash if the runtime changed. Install test/cal-kernels and the DN2 calibration modules (fadedlimes/analog, fadedlimes/bd, digikit/pluck). Use an EMPTY project (filters, LFOs and p-locks are not reset). In the Calibration tab run `kernels`, then `modules`, and Save run each.
3. Emulator: run the same profiles with `wb profile calibrate run --profile kernels|modules --emu` on a DN2 emulator from the same image (fw id must match). Then `wb profile calibrate fit` device vs emulator to make dn2-1.12.cal.json. Check the spread across kernels (>10 % means per-class factors). Validate real modules against the kernel factors.
4. Em loads the file in the Calibration tab (Active calibration). Write the finding (device/emulator calibration: factors, stock from device, ColdFire per owner). Update docs/plans/remote-control.md and profiling.md: debug-module reads over USB are proven on hardware.
5. Follow-ups:
   - shot needs an image with core/sample-pool.
   - freqshift needs a host command to route an effect.
   - The device MODULES list cuts author-name file names badly.
   - The launcher reported "no PGO" for a partly stale profile.
   - Patchkit budget (C8) should use device stock + the module factor.
   - Run the full tier once for the batch.

## Next steps: resonator bank filter (new window)

- DSP library is done (#647: sdk/dsp/filter/rbank.inc, svf.inc, util/exp2.inc, tan.inc; 2,489 insn per block per voice).
- Remaining:
  - (a) Filter DSP record in the .dkm DSP section (pack, dkneeds, loader/machines service rows; like the effect record plus per-voice state). About 1.5-2.5 days.
  - (b) E7b stubs at the three SHARC sites and filter dispatch in machines.dks (no new DN2 DSP imports; raise the coefficient bound 7 to 32).
  - (c) One emulator look for the module filter's knob record words and the coefficient-loop state index. The earlier dk:dev run did not load test/filter-gain: check how dk:dev selects store modules.
  - (d) P4 resonator bank module (knob 1 stock cutoff, SPRD, Q; 8 bars on the 51x17 graph). Then measure on the calibrated emulator and confirm on the device.
- Decisions: knob 1 = stock cutoff; graph via module canvas callback; O6 = A (type 16..31 saved in kit files).

## Working rules learned

- One fresh agent per step with a tight brief; reports at most 200 words.
- Name exact device targets; read failures with tools/nx/failures.mjs.
- Wait on events (RuntimeEvents), not wall time.
- One review per branch at the end.
- Main moves often (other sessions): runtime-touching branches go one at a time.
- Ask Em before merges and device runs.
