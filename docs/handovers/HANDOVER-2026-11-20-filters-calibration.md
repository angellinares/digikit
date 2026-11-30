# Handover 2026-11-20: filter machines and device/emulator calibration

## Goal (Em)

Finish profiling calibration (emulator vs physical device, ColdFire and DSP). Use it to calibrate budgets. Then measure a module on the device.

In parallel: module filter machines on DT2 and DN2. The first module is an 8-band mono resonator bank (knobs FREQ / SPRD / Q; knob 1 is the stock cutoff). It is not called "Slink" (a Hypnus Records product, itself a filter bank). Syntakt filters are out of scope.

## Merged today

- #644 runtime staging buffer 128 KiB (STAGE_BYTES 131072, runtime 0.10.1, store::read_span chunked reads; write watch and Python harness holes from stage_bytes).
- #645 finding 150: machine and filter setters, KitActive set-machine wrapper.
- #646 dkprof::calibrate, dk.calibration/1, wb profile calibrate fit/report (stock only from module-free cases).
- #647 sdk/dsp resonator bank (exp2, tan, svf, rbank; 2,489 instructions per block per voice; sdk:test-rig, sdk:typecheck).

## Open branches (lane: branch)

- sdk-ui: prof/p8d-main. P8d DSP stats window: marks in machines/fx dispatch, dsp-link window, PROFILE_DSP in the debug module (+6 instructions per call off, +55 on), runtime 0.10.2. The emulator proof is running (new PROFILE_DSP device case, gate-smoke, gate-pins, machines and fx subsets). Then review and PR.
- sdk-fixtures: prof/c2-midi-target. C2 MidiOut layer (dk-session), devices [midi] tables, dkmidi `--raw`. C3 dk.steps/1 step files, dk.calprofile/1 profiles (light, heavy, modules; a stock case is required), runner in workbench-core, `wb profile calibrate run`. Reviewed, fixes in (989923476). Next: one `wb profile calibrate run --profile light --emu` smoke run on DN2 and DT2 after P8d merges, then PR.
- sdk-design: e7/p0-static (fw.py cost, finding 148 SHARC dispatch), e7/anchors (filter anchors, data only), e7/e7a-service (dk_module_ctx_add_filter / dk_filter_add_page, FILTER record kind, sticky 16..31 key machines.filters, hooks: accessor, name, chooser list retarget, loader byte, knob requests; finding 151 filter descriptor rows; runtime 0.10.2). Reviewed, fixes in (a86a34de8). Next: first dk:dev iteration on DN2. Check these points:
  - The chooser shows "Filter Gain".
  - Knob 1 is the stock cutoff and knob 2 is GAIN.
  - The chooser can be opened twice.
  - The audio is unfiltered, as expected before E7b.
  - Which record words the knobs land on.

  Then DT2, then PRs (anchors first).
- t1-ab-main: fix/gate-test-deps. regression:test-host depends on plusdrive-format:cli; patchkit:sdk-coverage's three uncovered imports.

## Decisions (Em, today)

- E7 is feature work before the E8 restructure.
- First filter module: 8-band mono resonator bank. A Slink-style stereo ripple comes later as an effect module.
- Knob 1 of every module filter is the stock cutoff. The module owns knobs 2-3. The graph comes from a module canvas callback (51 x 17 px at x 21..71, y 7..23; stock leaves it blank for our types).
- O6 = A: the module filter type 16..31 stays in the sound byte and is saved in kit files. This is an agreed exception to extension-model rule 7 and to "session-only filters". Stock firmware or a missing module loads Multi-Mode.
- Calibration:
  - It runs through wb and a Calibration section in the workbench Profile pane.
  - Measurements come from the debug module (PROFILE_DSP, spans), never core/health.
  - Calibrate a model file, never the emulator's execution.
  - Use loadable calibration profiles plus reusable step files.
  - Runtime events for waits, PROFILE_DSP pull for data.
  - Emulator first, then the device.
- P8d: a third window-3 control word (block period). PROFILE_DSP start also starts ColdFire spans.

## Next steps, in order

1. P8d proof result, review, PR, merge (Em's OK). Rebase E7a and C2+C3 onto it (next runtime version).
2. C2+C3 smoke run on the emulator, PR.
3. SETUP debug-module command: sets machine and filter type through the firmware setters, from the UI task, logs SETUP_DONE. It needs e7/anchors merged and a way to reach KitActive outside a view (static read running).
4. C5 Profile pane Calibration section (mockup agreed: profile drop-down, Run, results table, fit, save).
5. C6 emulator captures of light, heavy, modules. Emulator-vs-emulator fit = 1.000.
6. C7 device: prove the debug-module reads over USB on hardware. Em believes remote keys and screen, runtime log and PEEK already work. The docs still say [O]: update docs/plans/remote-control.md and profiling.md once confirmed. Then device captures (Em). C8: the patchkit budget uses the calibration.
7. Filters:
   - E7a dk:dev, then PRs.
   - E7b SHARC side, after P8d merges. Three stubs per device: converter, coefficient dispatch, process dispatch. Filter contract: coef(state, cutoff, params) per block, and process(state, buf, n) in place.
   - E7c graph hook, dk_filter_set_graph, template.
   - P4 resonator bank module.
   - The hardware test of the 128 KiB buffer comes with the first flash that carries machines.dks over 64 KiB.

## Known issues

- A stray host test process from about 3 days ago in lane sdk-ui (PID 29478, dkrt-be65..., idle).
- Machine load was very high (load average about 60-80) from other sessions. Keep heavy builds to two at a time.
- DT2 MIDI: the manual states default channels only for tracks 1-8. The calibration runner refuses tracks above 8 on DT2 until a channel is set.
- Param 0xea is sent by both the machine and the filter setter (finding 150). The receive side is not examined.
