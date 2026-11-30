# Handover 2026-11-13: review of the profiling plan

For the session that works on [profiling.md](../plans/profiling.md). Status: **proposals for Em's review. Nothing in the plan or the
roadmap is changed.** The order in [sdk-runtime-roadmap.md](../plans/sdk-runtime-roadmap.md) stays as it is; every proposal fits inside
an existing item.

## Why

A session on SHARC emulator speed (2026-11-12 and 13) built by hand the joins that the address map and the profile model will give:
per-PC counts joined to sharcdb functions and DO loops, host instructions per tier, interpreted work by region. Two results matter for the
plan:

- The plan gives module cost in guest instructions. It does not yet say which emulator tier ran a function or why code was interpreted.
  With that added, the same report also explains emulator host speed.
- The stock cell "DN2 held" does not stand for the cases where time is lost: the runtime-patched workbench, machines that are not in the
  AOT training, our own modules, and boot.

The measured tables of that session are in [finding 127](../findings/127-sharc-speed-cells.md). They can serve as the acceptance test for the report of P1 (address map)
and P2 (shared library and `wb:cli` commands): the report must give the same tables.

## Proposed edits to profiling.md

| # | Section | Edit | Item it belongs to |
| --- | --- | --- | --- |
| 1 | 3.1 Layers | Add a layer "emulator build facts", developer machines only: per address, the AOT block and region, fast-tier root or fallback root, DO-loop extents. Sources: the generated core's tables, `config/emulator.json`, sharcdb. Add the generated core hash and the config hash to the map key | P1 address map |
| 2 | 5 first slice, 6 item 4, 12 | Move "guest instructions per function by tier, with the reason for interpreted work (barred by a runtime patch, no generated block, refused by the fast tier)" into the first ranking. Section 6 item 4 covers module code only; stock code needs the same. The "SHARC static against dynamic" row of section 12 moves up into it | P4 per-module cost; P5 host profiles |
| 3 | 5 first slice | The join on `r_<PC>` covers AOT code only. About half of the executed instructions run in fast-tier kernels, which have no host symbol. Add a per-run kernel table: guest entry address, host code range, size | P5 host profiles |
| 4 | 5 step 2 | Replace "one representative workbench case" by a fixed set of cells: stock held; runtime-patched workbench; one untrained machine (FM Drum or Swarmer); one own module; cold boot; the no-AOT build. Run each in the tests context and in the workbench context (only the workbench has auto-arming) | P5 host profiles |
| 5 | 9 Metric contract | Add distributions as metrics: DSP period time (p50, p99, max), ColdFire step bursts, link stalls. `tools/devtools/spikes.py` gives them. Live play needs a buffer well below 1 s, and that depends on the worst case | P2 shared library |
| 6 | 2 What exists | List the tools that exist: `tools/sharc_dev/aot_attrib.py --by-dyn` (dynamic host instructions per source function), `tools/devtools/sharc_cells.py`, `rt_matrix.py`, `fast_roots.py`, `xctrace_bottleneck.py`, `spikes.py` | - |
| 7 | 2 What exists | Add the fact: runtime patches bar whole AOT regions (`packages/emulator/sharc/src/code_diff.rs`), so unchanged code in such a region runs in the interpreter | - |
| 8 | 5 notes | "Two fallback roots ... failed the 2% criterion" holds for the stock cell only. On the runtime-patched cell the fallback roots gave 39.11G to 25.89G host instructions ([finding 18](../findings/18-dsp-performance.md), 2026-11-06). Say that the gain depends on the cell | - |
| 9 | 5 notes | "Loop undo-log ... removable cost is unknown": numbers exist, [D], not checked by a second agent. `docs/design/aot-mask-free.md` 8.1: loop-stack operations and undo log 8% of in-situ AOT instructions. Session count: about 110 host instructions per loop end; loop ends in loops outside the fast-tier roots are 2.82% of executed instructions (profile `fxprof-s3` joined to the 288 DO loops of sharcdb dn2-1.12) | - |
| 10 | 10 Proof discipline | Name host instruction ratios as the criterion for path-length changes (they repeat within 0.02%, AGENTS.md), with the paired timing A/B as the final check | - |
| 11 | 7.3 Calibration | Add a first calibration without new device code: compare the HEALTH cycle delta per block on the device ([finding 125](../findings/125-dsp-cycle-counter-consumers.md)) with the emulator's instruction count per block for the same patch. It gives a whole-DSP stall factor and checks the assumed 1 GHz clock (666,667 instructions per frame). Needs only the device transport | Before P8 `DK_SPAN` and P9 device calibration |
| 12 | 7.4, item 10 | Consider SHARC PC sampling next to ColdFire PC sampling: a timer interrupt counts the interrupted address. It gives a hardware profile of stock DSP functions. Unproven until modelled in the emulator | P10 PC sampling |
| 13 | 13 Items | Item 7 (clock audit) is done (finding 125); the table does not say so | - |

## What stays

The layers, "host-side only", the artifact contract, the modes, the proof discipline and the rejected list.

One caution on the rejected list (section 11): it rejects small guard and word-band experiments without new evidence. The session found a
candidate in that family: a second page table that holds only pages whose bytes are all present and dirty, so the common access skips the
bitmap test. Slice 3 of `aot-mask-free.md` already improved this path once, and an out-of-line variant was tried and dropped (8.3). The
candidate needs its own evidence before work starts.

## Effect on priority

None on the order. P1 (address map) grows by the tier layer (about half a day). P4 (per-module cost, refusals) reports stock code too. The
first slice of P5 (host profiles, parked) becomes "read the P1 and P2 report". Emulator speed work then starts from that report.

Emulator speed serves module work directly in two places: module DSP code is never AOT, so module tests run in the slow tiers
(`digikit/pluck` 0.518 of real time in the tests context, 0.744 in the workbench, finding 18, 2026-11-09), and stock machines outside the
AOT training run at about 0.09 of real time in the tests context.

## Open

- The session's tables are in [finding 127](../findings/127-sharc-speed-cells.md) (draft, uncommitted, not in the index of
  `docs/FINDINGS.md` yet). Its section 1 table is the acceptance test named above.
- [O] Lanes `gen-all` (branch `lane/train-broad`) and `arm-loops` (branch `lane/aot-cost`) exist since 2026-11-09 at b65d81dd, clean. That
  commit (rt_matrix cells for FX, pattern, page sweep and DT2; `--profile` capture) is not on main. Em decides whether broad AOT training
  restarts there.
