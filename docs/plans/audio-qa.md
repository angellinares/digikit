# Module audio quality (plan, 2026-11-28)

Status: plan for Em's review. Replaces the design draft of 2026-11-02, which predated the SHARC-only rig, the shared conformance
suite, the native `dsp-quality` runner and the target fixture. Layer 1 exists, and layers 2 to 5 are proposed.

## Goal

Every machine and effect module gets a baseline that shows its output has no faults, both in isolation and through the firmware,
without module-specific code. A module adds only short declarations of what it is meant to do. The same checks run in the
`test-dsp` gate, in Workbench and in `wb`, and on audio captured from the emulator or over USB.

## Layers

| Layer | Question | Where it runs | Per-module work |
| --- | --- | --- | --- |
| 1. Contract | Does it crash, corrupt memory, overrun its budget or emit NaN? | Rig, `test-dsp-conformance` (exists) | None |
| 2. Output faults | Is the output sane: no clipping, DC, clicks, runaway or stuck tails? | Rig, extends layer 1 | None (an optional declared neutral setting) |
| 3. Target baseline | Does it load, route and sound through the firmware without faults? | Emulator fixture, then USB | None |
| 4. Behaviour | Does it do what it is for (pitch, sideband, decay time)? | Rig cases and target scenarios, one vocabulary | A few declared checks |
| 5. Listening | Does it sound right? | `listening.toml` scene, rig render and target take | A scene choice |

The baseline layers (1 to 3) carry most of the load. Layer 4 catches modules that run cleanly but do the wrong thing. ASCEND on
the generic one-note stimulus passed every check while it was inaudible, because a slow phaser on one short sine is a fixed gain and
phase change.

## Decisions

- **One check vocabulary.** The rig's declarative check kinds (`docs/TESTING.md` "Sound checks") are the language for layers 2 to 4.
  Target scenarios use the same `kind` names and fields on a named take. Kinds that only the rig can see (instructions, state words,
  sample-exact pins) are refused in a target scenario.
- **One analysis core: Rust `packages/dsp-quality`.** It already implements the check kinds for Workbench and `wb module quality`,
  as the 2026-11-02 draft decided. Target checks are evaluated natively. `packages/dsp-fixture` runs the scenario's checks on the
  captured takes before it publishes the report, so the TauriHost and the NodeHost get the same results and the webview only
  displays them. No third implementation in TypeScript.
- **Faults fail, limits are per module, drift comes later.** This order is from the 2026-11-02 draft, unchanged.
- **Thresholds come from numbers.** Each threshold is set from a numeric report over the shipped modules (worst value seen plus
  margin), never guessed and never set from a hash. A sound change of a shipped module goes to Em, as with PCM pins.
- **No new test suites.** New checks run inside runs that already exist. Layer 2 adds checks to the conformance run on the inputs it
  already generates, and target checks replace the generic `check-audio` in the existing fixture scenarios. No new device tests:
  the existing fixture runs are the emulator proof. New analysis code gets a few synthetic-signal unit tests, nothing more.
- **Layer 2 runs on the rig, not the emulator.** The rig is deterministic and takes seconds. The emulator is for what only the
  firmware path shows (layer 3).

## Layer 2: output faults (all modules, rig)

| Check | Method (references) | Stimulus | Catches |
| --- | --- | --- | --- |
| Clipping and true peak | Runs of full-scale samples; true peak over 4x oversampling (ITU-R BS.1770 annex 2) | Reference-level noise and sine at default settings | Gain staging, hard clipping |
| DC offset | Mean over the steady part | Noise, square | Biased filters, asymmetric nonlinearity |
| Silence in, silence out | Level after the input stops falls below a floor within a declared time | Burst then silence | Tails that never end, self-noise |
| Clicks and zipper noise | High-passed residual peaks around control changes | Sine while a parameter sweeps, MIX steps, note on and off, retrigger | Unsmoothed controls, voice-steal clicks |
| Stability | Energy over a long run does not grow | Noise, feedback-type parameters at maximum | Runaway feedback |
| Stereo sanity | Channel order, polarity, correlation of a mono input | Left-only, right-only, mono noise | Swapped or inverted channels |
| Loudness window | Integrated loudness (ITU-R BS.1770 / EBU R128) against the input | Default render | Modules far louder or quieter than expected |
| Neutral setting | Output equals input, or the return is silent | Noise at the declared neutral setting (MIX 0, DEPTH 0) | Leaks in a neutral or bypassed state |
| Aliasing (nonlinear modules) | Inharmonic energy on a sine sweep (AES17 style measurement) | Log sweep at several levels | Aliasing distortion |

New stimulus beyond the current conformance matrix: parameter sweeps during audio, extreme combinations (not only one knob at a
time), input level steps from −60 to 0 dBFS, bursts separated by silence, and differing left and right inputs. Machines also get
velocity range, fast retriggers and voice stealing.

## Layer 3: target baseline (all modules, emulator then USB)

The fixture boots a private card with a test project. For an effect, the project plays the module's listening scene stems as samples
from a pattern, with the send or master route and the declared parameters. For a machine, it plays the backing plus the machine on a
track. Checks:

- the module loads and routes (as today);
- no clipping or true-peak overs on the master;
- the wet take audibly differs on broadband material: `band-change`, level, spectral and time-varying change in 64 log-spaced
  bands (`dsp-quality`);
- a loudness window against the dry take.

The same test project is what the USB workflow creates in a free slot (the handover's USB seam map), so the emulator run rehearses
the hardware run.

## Layer 4: behaviour (per module, declared)

A module declares what proves its purpose, once, in the shared vocabulary: in `tests/rig/*.toml` for the isolated module, and in
`tests/target/*.toml` where the firmware path matters. Examples:

- ASCEND: a sustained sine of about 9 s, with `tone-fit` checking that the shifted sideband appears and the other is absent;
- a machine: `pitch-hz` follows the note, and `decay-time` stays within its range;
- a reverb: tail energy and `decay-time`.

On the target, amplitudes are measured relative to the dry take, because track, send and mixer gains differ from the rig.

## Order of work

1. **Target checks through `dsp-quality`.** Done: scenario `check` steps and the default checks are evaluated natively
   (`check_takes`, stateless, for emulator and USB takes), and `band-change` is a kind. This replaced the generic `check-audio`.
2. **Layer 2 fault checks** on the rig over the shipped modules. Set thresholds from the numeric report, then enable them as
   failures.
3. **Test-project stimulus** on the emulator (listening-scene samples, pattern and parameters), together with the USB rehearsal.
4. **Move each module's target scenario** onto declared behaviour checks, starting with ASCEND.

Payoff: high. Layers 2 and 3 cover every current and future module with no per-module code. Confidence is medium for step 1 (it
depends on parity, below) and high for step 2. Step 3 shares its unknowns with the USB flow.

## Open questions

- **Parity between the two existing implementations.** The `test-dsp` gate evaluates checks in TypeScript (`sharc-rig-kit`), and
  Workbench evaluates them in Rust (`dsp-quality`). Is parity tested? Should the gate move onto `dsp-quality`? Moving it touches
  `sharc-rig-kit` placement, which another session is changing; agree the order with it first.
- **Relative levels on the target** for master inserts, where the dry take is the baseline boot.
- **True-peak and aliasing methods** on 48 kHz SHARC output: settle the oversampling factor and the sweep.
- **USB capture:** whether each device is a class-compliant USB audio input (from the 2026-11-02 draft).
