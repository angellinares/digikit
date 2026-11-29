# 127. SHARC emulator speed: host time per tier on the cells in use (2026-11-13)

Scope: one measurement session on DN2 OS 1.12, `main` at b17ec71a, M3 Max. Plain builds (no PGO) unless stated, generated core
`out/native/dn2-audio/gen` (CORE_FINGERPRINT 4ff4edde). Marks: **[D]** measured or read once, **[O]** open. No number here was checked by
a second agent. Run outputs were in a session scratchpad and are not kept; the commands are named so the runs can be repeated.

Clocks: "host s per audio s" is DSP thread CPU; "host instructions" is `cpu.dsp_thread_insns_per_audio_s`; guest counts are SHARC
instructions per audio second. A plain build needs about 18 to 26% more DSP CPU than a PGO build ([finding 18](18-dsp-performance.md)).

## 1. Host time per tier

`tools/devtools/rt_matrix.py --tier-time` (10 s of audio after a 3 s settle) for the daemon cells; `coupled-run` on the first-boot
fixture of `tools/devtools/fast_roots.py` (6 s, trig1-hold) for the runtime-patched cell. Contexts as in `config/emulator.json`: tests
has no auto-arming, workbench has `SHARC_FAST_AUTO=4,2,0`. **[D]**

| Cell | Context | RT | Guest M/s: AOT / fast / interp | Host s per audio s: AOT / fast / interp | DSP thread | CF thread |
| --- | --- | ---: | --- | --- | ---: | ---: |
| Runtime-patched, trig held | tests | 0.70 | 209 / 295 / 2.4 | 0.797 / 0.387 / 0.210 | 1.43 | 0.56 |
| Runtime-patched, trig held | workbench | 0.62 | 173 / 331 / 2.1 | 0.652 / 0.719 / 0.189 | 1.60 | 0.58 |
| FM Tone with delay | tests | 0.885 | 235 / 267 / 0.64 | 0.798 / 0.179 / 0.084 | 1.10 | 0.57 |
| FM Drum | tests | 0.116 | 222 / 131 / 108 | 0.795 / 0.107 / 7.573 | 8.51 | 0.57 |
| FM Drum | workbench | 0.667 | 193 / 265 / 3.3 | 0.639 / 0.512 / 0.275 | 1.46 | 0.56 |
| `digikit/pluck` | tests | 0.444 | 202 / 140 / 15.2 | 0.752 / 0.368 / 1.071 | 2.23 | 0.58 |
| `digikit/pluck` | workbench | 0.625 | 160 / 193 / 4.8 | 0.588 / 0.578 / 0.369 | 1.57 | 0.59 |

The runtime-patched cell ran on `coupled-run`, the others on the daemon: compare RT inside one cell only. Another emulator overlapped the
FM Drum tests run, so its RT is low by an unknown amount; its tier split is not affected.

Read from the table:

- **[D]** AOT code costs 0.59 to 0.80 host s per audio s in every cell, at about 3.4 to 3.8 ns per guest instruction.
- **[D]** One interpreted instruction costs 70 to 131 ns. In the trained cells 0.1 to 0.5% of the guest instructions take 8 to 15% of the
  DSP time. In the tests context an untrained machine spends 89% of its DSP time in the interpreter, and `digikit/pluck` 48%.
- **[D]** Auto-arming gives 5.7 times the RT on FM Drum and 1.4 times on `digikit/pluck`. On the runtime-patched cell it costs 12% RT
  (23% more DSP CPU, 15% more host instructions): 36M guest instructions per second move from AOT to auto regions, and the fast tier's
  time rises from 0.387 to 0.719 s. PCM is equal in every pair.
- **[O]** An arming rule that leaves code with a usable AOT block alone would keep both gains.

## 2. Interpreted work on the runtime-patched cell

`SHARC_CODE_LOG` and `fast_roots.py rank` on a 3 s capture (7.2M interpreted instructions). **[D]**

- 44 differing PCs bar 106 AOT entries; no range is barred whole.
- 57.0% of the interpreted instructions lie outside any generated block. The other 43% are in blocks barred by the 44 changed PCs.
- Top regions: 0x1c9aea..0x1c9b30 11.0% (the DO loop of finding 18, barred), 0xb8a949 3.7%, 0x1c0b3c 3.7%, 0x1c06fe 3.2%.

## 3. Fast tier on code that AOT runs today

Method: rank functions outside the fast roots by guest instructions, arm the fast tier at every static block start of the top N next to
the 13 default regions, `sharc_cells.py` on the first-boot fixture. PCM equal. **[D]**

| Config | Host G/s | Guest M/s: AOT / fast / interp | Kernel calls M/s | Mean instructions per call |
| --- | ---: | --- | ---: | ---: |
| Default | 27.05 | 208.9 / 294.7 / 2.4 | 1.20 | 245 |
| Top 10 functions (438 entries) | 27.49 | 160.4 / 343.1 / 2.5 | 2.04 | 168 |
| Top 20 functions (678 entries) | 30.90 | 118.2 / 385.2 / 2.5 | 5.24 | 73.5 |

Kernel exits in M per s by reason: default stop 0.393, ret 0.325, edge 0.257, exit 0.200, call 0.023, guard 0.004; top 20 edge 2.64,
ret 1.459, stop 0.805, exit 0.260, call 0.047, guard 0.030.

- **[D]** Refusals do not limit this: 232 refused regions by default, 301 with the top 20, and the new ones are stops before an entry.
- **[D]** The added calls end at a return, a region edge or a stop. Each added call costs 520 to 950 host instructions net of the AOT work
  it replaces.
- **[O]** The fast tier runs these instructions more cheaply than AOT, and the engine round trip per region end takes the gain away. The
  ceiling of kernel-to-kernel transfer without the engine is not measured.

## 4. DO-loop ends in AOT code

Per-PC counts of an interpreter-only run joined to the 288 `DO UNTIL LCE` loops of sharcdb dn2-1.12. Derived, not counted by the engine. **[D]**

- 74.6% of the executed instructions lie in DO-loop bodies; 24.3M loop ends per audio second in all tiers.
- At most 13.2M of them per second run in AOT code. At about 110 host instructions each (a path count of two regions in the generated
  code, about +-15%) that is at most 1.45G host instructions, 5.4% of 27.05G.

## 5. Build without AOT (the generic core)

Generic core, trig1-hold on the same fixture, steady state from 3 s to 6 s, PCM equal in all three. **[D]**

| Fast-tier arming | Host G/s | DSP host s per audio s | Interpreted M/s and share | Kernels built / refused |
| --- | ---: | ---: | --- | --- |
| auto 4,2 with `SHARC_FAST_FOLLOW=1` | 65.5 | 3.57 | 14.0, 2.76% | 2291 / 288 |
| auto 4,2,1 (the browser context) | 90.7 | 5.38 | 36.6, 7.2% | 1086 / 137 |
| verified regions with auto 4,2,0 | 85.9 | 5.07 | 36.1, 7.1% | 1071 / 138 |

- Interpreted instructions by reason with follow: no stop recorded 32.0%, a form that cannot be lowered after a stop about 20%
  (18a, 17b, 5a, 25a), dynamic branch 6%, MODE1 bank 4.4%. By function: 0x1c0c76 12.3%, 0x1cdb56 10.4%, 0x1c8ef1 9.3%.
- **[O]** Finding 18 gives 5.12 s and 5.78% for the follow configuration on 2026-10-12 (DN2 1.11, another scenario); no paired run.
- **[O]** Whether the browser can use follow is not tested (kernel count doubles).

## 6. Cold boot

One DN2 cold boot to ready on the daemon: 40.2 s; two fixture boots 40.8 s and 38.1 s. **[D]**

- ColdFire: 846M instructions. Fast-tier compile: 664 kernels in about 0.4 s. Compile is not the cause.
- **[O]** The tier split of the DSP during boot cannot be read: no tier counters exist before audio flows.

## 7. Static counts of the same session

- **[D]** Memory access in AOT code (disassembly of three hot regions): 28 host instructions on top of the load and 31 on top of the store;
  0.40 accesses per executed instruction (profile `fxprof-s3` joined to sharcdb `mem_access`). The per-byte present or dirty bitmap test is
  10 of them, the normal-word band test 7.
- **[D]** The float fast path in `packages/emulator/sharc-rt/src/rt/bnd.rs` is exact: 620M operand pairs against a reimplementation of
  `sharc_core/floats.py`, no mismatch. A guard that accepts every normal result exponent is wrong for multiply at result 0x00800000.

## 8. Corrections to earlier reading

- The cell `sharc_cells.py --state dn2` is the runtime-patched first-boot fixture, not stock "DN2 held". Its 27.05G (plain build) does not
  compare with the 24.52G of finding 18's cost model.
