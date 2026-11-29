# Handover 2026-11-19: extension model, LFO shapes, service validators

Start from `docs/plans/extension-model.md` (section 6 is the status table, partly stale: see "Plan update" below), then this file.

## Merged to main (2026-11-18/19)

| PR | Content |
| --- | --- |
| #608 | Plan, E0b findings 147-149 (transport state, filter machines, LFO waveforms), E2 builder exports from sdk.toml |
| #609 | E3: one key rule, sticky ranges, role check, LFO keys |
| #610 | E4: service contract suite, machines rows through FwMem, fx row fix |
| #611 | Boot window: test cards built with a verified +Drive superblock (checked word at +0x34), DT2 strict readiness accepts "check not needed", target-neutral settle step `packages/test-support/src/boot-window.ts`, Nx: test-only projects depend on the services' `bind`, synth.ts format |
| #612 | E6 LFO shapes: lfo service, MIDI-CC rig, DSP-frame reads, voice-slot trigger with exact SPH phase, full-scale fixtures, gap page draws TRI and "----" |
| #613 | Fix refusal test since E6: `core/lfo` in the `coupled` image, refusal test uses the bound lfo service file |

## In flight: lane `/Users/em/src/digi/lanes/lfo-shapes`

| Branch | Content | State |
| --- | --- | --- |
| `svc/validators` (PR C, #614) | Required `validate_records(kind, bodies, &mut dyn FnMut(Problem))` on the `Service` trait (ABI word changes); every service implements it (lfo, fx, machines via one accumulator `Acc`; samples and test services `accepts_records!()`); `patchkit records --check` behind the patchkit feature `record-rules` (CLI only, not the daemon); clippy errors that were on main; `module:new` false duplicate id; plan E8 classes of the image modules | reviewed twice; gate C GREEN 2026-11-19 06:11 (refusal both, lfo.device both, machine-rows dt2/dn2, fxpages fx-pages both, digikit/shot dt2 + dn2-pool, gate-smoke, gate-pins); PR opened (see below), waits for Em's OK to merge |
| `lfo/shapes-1` (PR D) on top of C | `lfo-shape` module kind (`mise run module:new -- lfo-shape AUTHOR/NAME`, `sdk/templates/lfo-shape`, `module:check` runs the service validator), module `digikit/lfo_shapes_1` (modules/lfo/lfo_shapes_1): STP4 PULS HSIN ABSN SOFT DUCK WOBL, full scale, all graph tiles clean | host-green; no device gate needed (fixtures cover the record path); needs Em's sound approval from an emulator report before opening |

Other lanes: `/Users/em/src/digi/lanes/ext-model` holds merged branches only (backups `*-pre-*`). Em removes lanes and branches.

## Next, in order

1. PR C is open: Em's OK to merge, then rebase `lfo/shapes-1` onto main (branch pushed, PR D not opened).
2. Sound report for the 7 shapes in the emulator (dk:dev with `--store 'digikit/lfo_shapes_1*'` on top of the lfo service; output swing per shape from the DSP frame, graph next to the measured wave), Em approves, open PR D.
3. Hardware trial kit: prove the workbench flow in the emulator first (flash device image, put the BOUND `services/lfo.dks` and a shape module on the card, select in SETTINGS > DIGIKIT > MODULES), then short steps for Em: what to do, what to see, how to back out (safe mode, stock reflash). Em has not tried LFO shapes on hardware yet.
4. E5 machine reload (Em's priority), then E6c ranges service, E0a rerun, E7 filters, digikit-project.
5. Beside E5: test-speed PR from the wait audit: fx-routes-persist 44,000-frame steps, project-kit load/save fixed 6 s / 3.5 s waits (wait on firmware state), machine-rows stableFrameHash used as a wait, boot-restart fixed settle, LFO rig waits; shared helpers (pickSine, fx-track-ui, memaudit-kit) later.

## Plan update still to do (one docs commit, in PR C or D)

Section 6: E6 done (PR #612); add the service validators item and the LFO template/module item; O8 accepted as a feature (MIDI CC on WAVE reaches shape numbers); O10 open (after a CC the name shows only after the next full page redraw); boot window done (#611/#613); test-speed follow-up. E8 is already updated on `svc/validators`.

## Decisions taken

- Validator is a required method on `Service` (Em: option 2, compile-time enforcement, ABI change accepted).
- `core/lfo` stays an image half (interrupt-context stubs with pointer slots); the regroup into `services/<x>/image/` etc. is E8 (inventory in the plan).
- LFO shape tables are literal in module.c (formulas in the README); a generator can come later.
- 7 shapes in the first set; raising the 8-shape global limit later.
- Device tests drive firmware paths (MIDI CC, notes) and read stable firmware state; no knob searches, no fixed waits where state exists.

## Lessons

- A narrow gate must include the tests of every module whose files the change touches: E6's gate ran only the LFO files and missed the refusal test (fixed in #613).
- Lanes keep `dist/` artifacts from other branches: a branch switch can test stale bound files (seen at the E4 tip). Check `dist/svc-bound` ages or rebuild `:bind` when switching.
- patchkit is linked into the daemon: new patchkit dependencies change the daemon's build inputs (verify_build refuses); keep host-only features behind a cargo feature.
- Read the provider's MOD_LOAD event (needs the debug module selected) to see why a service failed to load (E_IMPORT here).
