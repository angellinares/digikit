# Ledger: the Python scenario `pages-dyn-pluck` is ported to TypeScript

Deleted: `modules/machine/digikit/pluck/tests/scenarios/pages-dyn-pluck.toml`, `tools/patchkit/pk_digikit_pages.py`, and in `tools/patchkit/pk_digikit_scen.py` the kind `pages`. Fixture: `test/sine` (one parameter, run-time machine, no content module). Status: the DT2 target below has to pass before this lands (DT2-specific: the hook is `core/rows` on `SourcePageView`, DN2 is untouched).

| Python assertion | Test |
| --- | --- |
| an added machine never draws the sample view | `runtime/core/tests/machines/src-page-dt2.device.test.ts`: one page, index 0 (the sample view is the second page, so it cannot be shown) |
| no page dots on any SRC frame | same: the page vector holds one entry (the dots draw only for more than one) |
| SRC again, DOWN, UP leave the frame body unchanged | same: pages 1, index 0 after each key |
| the encoders change the frame | COVERED: `machine-rows-dt2.device.test.ts` "the SRC knob of Sine" (the Level word moves) |
| run-time pluck frames equal the patched-in twin's | DROPPED: the twin is a patched-in module; the hook decides by type, which the one-page assertion covers |
| stock SAMPLE, WERP, REPITCH keep dots and the sample view on the second page | same: types 0, 1, 3 have two pages and SRC again flips to index 1 |
| the same after an added machine was on the track | same: the stock loop runs again after the run-time machine |

Nx target: `core/runtime-machines-tests:test-device--src-page-dt2--dt2`.
