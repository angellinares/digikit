# Handover 2026-12-01: test architecture

State at the end of the test-architecture work. Reference: [TESTING.md](../TESTING.md); rules for agents: AGENTS.md "Checks".

## What it is now

- **Three levels** (`tools/nx/test-levels.mjs` is the one table): `test` (`mise run test`; no firmware, no built artifact, runs on CI),
  `integration` (`test:integration`; real built artifacts, wasm, the SHARC rig), `e2e` (`test:e2e`; boots firmware). `test:all` is the merge
  gate over all three plus builds and checks. `test:plan` explains a selection and runs nothing; `test:full` runs only when Em asks.
- **Selection**: `nx affected` against `DIGI_GATE_BASE` (default `origin/main`) for everything but device tests; device tests are picked by
  ownership (`test-subset.mjs`, `runtime-areas.json`), on the primary device (DN2), with a rotating slice of the other device's halves and
  the `gate-device-smoke` set. `test:plans` replays the gate on the last merges; `test:ledger` proves no case was lost in a move.
- **Keys**: one cache key per device test, `test-device--<file>--<dev>`. The device-test `-all` twins and merge keys are gone;
  `DIGIKIT_TIER=full` runs the same targets uncached. Conformance and stock keep their `-all` twins and merge keys (step 4c, parked).
- **Guards**: undeclared-artifact guard (the fix is the record, never the test); rig preflight; passive read audit in the gate (report only,
  `DIGI_GATE_READ_AUDIT=fail` to enforce) and a setup-only mode; fixed-waits ratchet; `agent_guard.py` blocks wide runs and `test:all`
  while `out/device-window` exists.
- **Harness**: `packages/test-support/src/{emulator,rig,card,safety,guest}`; `tests/regression` keeps one-line re-exports at the old paths.
- **dk:dev** is TypeScript (`tools/devtools/dk-dev.mjs`, `packages/test-support/src/dev/`); daemons end with `--exit-with-stdin` or `--idle-exit`.
- **Agent workflow**: (1) `mise run test:changed` while iterating, which must end with 0 rig problems; (2) run the printed `device proof now`
  command at a milestone; (3) `mise run test:all` once before merge and quote its selected and skipped lines.

## Merged in the closing stretch

| PR | What |
| --- | --- |
| #896 | Passive read audit in the gate and the setup-only audit mode |
| #898 | `test:changed`: the tests to run, without judging |
| #901 | `mise run status` and cross-lane gate history |
| #902 | Rebuilt nine stale committed runtime and service objects |
| #903 | Syntakt `core/sdhc-large`; fast USB on every emulator image |
| #904 | `dk:dev` in TypeScript: runtime module reload, self-ending daemons |
| #905 | Read-audit key fixes (2,406 gaps to 0), device-test `-all` twins and merge keys deleted, gate base `origin/main` |

## Open items

- `memaudit` fails on DN2 and DT2.
- Untriaged from the full-tier audit: `upload--dt2`, `fx-track-route--dn2`, `modules-capacity--dt2`.
- `modules/machine/digikit/shot/tests/test_shot_playback.py[dt2]` fails.
- Flakes: `test_pk_harness_units` part_jobs timing; `digikit/shot` voice-syntakt (5 s); `core/runtime` rust-tests `module_cmds` "sections"
  (shared fake state); `fadedlimes/analog` `test-dsp-conformance` SHARC asm (120 s) under load.

## Proposed next: integration-selection spike

A change in `packages/test-support` or `runtime` selects 218 of 259 tasks, because every integration target depends on the package
transitively. Plan: split `packages/test-support` into small Nx projects (emulator, rig, card, safety, guest, dev, fakes) and give the
integration targets non-transitive inputs, then replay `test:plans` and compare the selected counts. Payoff: a harness edit stops
selecting the whole repository. Confidence: medium; the barrels in `tests/regression` and `DRIVER_ROOTS` in the keys are the risk.

## Parked

Committed `.dko.json` redesign, coverage as a gate, mutation check, replay-as-cache, step 4c (conformance onto the narrow key), a slot-bus capability.
