# Handover 2026-11-21: calibration done, next the resonator bank filter

## Goal (Em)

Continue the resonator bank filter machine. Calibration gave its result (finding 157); device measurement works end to end.

## Open PRs (all host-green, each reviewed or under review; merge only with Em's OK)

| PR | Branch (lane) | What | Proof still open |
|---|---|---|---|
| #680 | wb/target-link (sdk-fixtures) | Workbench target links recover after a device restart (DkTransport recover/close, DkSession retries via recover, onLink drives the indicator, Rescan reconnects, RemotePage keeps panels mounted) | Em: one `modules` device run on this branch (hardware proof). No emulator gate: harness transports have no recover, exchangeLoop behaves as on main for them. |
| #681 | wb/calibration-progress (emu-companion) | Calibration pane: `capture 7 / 33 · mem · 2 min left`, table per capture, time left by position, short profile texts | none (UI; look at it once) |
| #683 | nx/driver-keys (cap-fix) | Device-test merge keys hold the subject, not the driver (dk-session, test-support, control-client; DRIVER_SUBJECT_FILES stay); -all twins for conformance, stock, regression keep full keys (run on request); routine full run removed from AGENTS.md; test:subset adds smoke/pins only when affected | none (cache keys; measured: a dkupload-core.ts edit selects nothing in the merge gate; the 53 -all twins keep full keys, run on request) |
| #684 | prof/cal-fit (card-guard) | dkprof fit pairs within 1% calls per block, reads saved runs (dk.calcaptures/1); finding 157; profiling.md 13.2 | review running at handover |

Merge order: #683 first is independent; #680 after Em's `modules` run; #681 and #684 any time.

## Calibration result (finding 157)

- DN2 1.12, kernels profile, device and emulator: factor alu 1.01, dm 1.08, mix 1.46, branch 2.10, mem 2.69. Fit 1.36, budget 2.77 (never underpredicts), spread 160 %.
- One factor per device cannot estimate module cost. Per-class model (instruction class counts per module from the SHARC rig, sum of count x factor) is a plan item in docs/plans/profiling.md 13.2, not started (about 1-1.5 days).
- Calibration file: ~/src/digi/dn2-1.12.cal.json (15 DSP pairs; ColdFire spans do not pair: span rate differs about 2 %, informational). Data: ~/src/digi/calibration-kernels-{dev,emu}.captures.json.
- For the resonator bank: memory access costs 2.7x on the device. Where per-voice state and coefficients live may matter more than instruction count [O]. Measure the filter on the device with the Calibration tab (a `modules`-style profile case for it).

## Next: resonator bank filter (from HANDOVER-2026-11-21-calibration-filters.md)

- DSP library done (#647: sdk/dsp/filter/rbank.inc, svf.inc, util/exp2.inc, tan.inc; 2,489 insn per block per voice).
- (a) Filter DSP record in the .dkm DSP section (pack, dkneeds, loader/machines service rows; like the effect record plus per-voice state). About 1.5-2.5 days.
- (b) E7b stubs at the three SHARC sites and filter dispatch in machines.dks (no new DN2 DSP imports; raise the coefficient bound 7 to 32). Lane sdk-design has e7/e7a-service (reviewed; needs rebase to the next runtime version) and e7/e7b-dsp (findings 151/152 clash with main's Syntakt 151-154: renumber at rebase; main is now at 157).
- (c) One emulator look for the module filter's knob record words and the coefficient-loop state index; check how dk:dev selects store modules (test/filter-gain did not load).
- (d) P4 resonator bank module (knob 1 stock cutoff, SPRD, Q; 8 bars on the 51x17 graph). Measure on the calibrated emulator (budget factor) and confirm on the device.
- Decisions kept: knob 1 = stock cutoff; graph via module canvas callback; O6 = A (type 16..31 saved in kit files).

## Follow-ups found this session

- Second infra PR (agreed): the Python-driven emulator targets (fx family, smoke, card, pins, dt2-tone, fast-roots) key on runner/report code (coupled.py, pk_harness.py, render_cache.py, ...); jsToolchain puts pnpm-lock.yaml in many keys. First a per-file list for Em: "drives and reports" vs "changes what runs" (native_emu.py region env and pk_dsp_budget.py are subject). Same twin pattern.
- dist/modules/dn2/debug.dkm was stale (E_PROTO on SETUP until repacked): a missing build edge.
- `wb --emu` needs a hand-started emulator set to run mode (digi_client run.mode free); make `wb profile calibrate run --emu` start it.
- The emulator kernels run took 80 min wall.
- PGO profiles of DN2 and DT2 are stale (`mise run perf:pgo:dn2|dt2`).
- gate-stock and the regression stock tests: inputs are hand-written globs.

## Working rules learned (in AGENTS.md or the PRs)

- Device tests are end-to-end: they key on their subject; driver code is proven by host tests with fakes, the full-input run only when Em asks. No broad subsets: name only tests that can observe the change; gate-smoke/gate-pins only when affected selects them.
- A squash with `git reset --soft origin/main` must check the merge base first (a moved origin/main reverts other merges).
