# Ledger: the Python scenario `pages-dyn-pluck` is ported to TypeScript

Deleted: `modules/machine/digikit/pluck/tests/scenarios/pages-dyn-pluck.toml`, `tools/patchkit/pk_digikit_pages.py`, and in `tools/patchkit/pk_digikit_scen.py` the kind `pages`. The scenario ran the run-time `digikit/pluck` machine (a content module) on a DT2 in one boot, and the stock machines on a second boot with an empty card (run in parallel). It took 4x PNG frames and judged them with three pixel functions: the sample view (a line across row 157, more than 300 lit pixels), the page dots (the right edge, rows 120 to 172) and the frame body (below row 44). It never compared against a patched-in twin of the module. Fixture now: `test/sine` (one parameter, run-time machine, no content module); the stock machines are checked in the same boot, before and after the added machine. Status: the DT2 target below has to pass before this lands (DT2-specific: the hook is `core/rows` on `SourcePageView`, DN2 is untouched).

The pixel regions are the old ones in pixel units (4x PNG divided by 4: sample view row 39 with more than 75 of 128 columns lit, dots at x 124..127, y 30..42, body from row 11); they are not yet run on a device.

| Python assertion | Test |
| --- | --- |
| an added machine never draws the sample view | `runtime/core/tests/machines/src-page-dt2.device.test.ts`: the frames show no sample view (pixel test, with the stock frames as positive control) and the page vector holds one entry |
| no page dots on any SRC frame | same: the frames show no dots; the page vector holds one entry (the dots draw only for more than one) |
| SRC again, DOWN, UP leave the frame body unchanged | same: the frame body (rows 11 down) equals the idle frame after each key; pages 1, index 0 |
| the encoders change the frame | COVERED: `machine-rows-dt2.device.test.ts` "the SRC knob of Sine" (the Level word moves) |
| stock SAMPLE, WERP, REPITCH keep dots and the sample view | same: types 0, 1, 3 have two pages, SRC again flips to index 1, dots on both frames and a sample view on one |
| the same after an added machine was on the track | same: the stock loop runs again after the run-time machine, with the same frame checks |

Nx target: `core/runtime-machines-tests:test-device--src-page-dt2--dt2`.
