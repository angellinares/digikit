# Handover 2026-11-21: Syntakt on hardware, card write guard, step 7

## State on main

Merged this session: #620 (Syntakt bring-up: packed section 7, bootstrap margin guard, view keys, store at 1 to 1.5 GiB checked against the driver's capacity; safe mode from the first boot on all devices), #655, #657 (R12-8 step 7: DSP row tables and fault logging in the machines and fx services), #669 to #672, #674, #675 (an ours-but-headerless store is an empty store), #677 to #679, #682 (card write guard, `core/card-guard`), #685.

Em's Syntakt (st 1.42, `device` set, runtime 0.10.5, card guard on): boots; MODULES works; the digikit store works (finding 154 section 6); `digikit/remote` installed from the workbench and running; INFO `card_guard` 0 refusals. Card: 0x3a4000 sectors (the 4FTE4R part, enhanced area set).

## Follow-ups (not started)

- Test harness and Nx name devices to decide "cold boot, no ready snapshot" (`ALL_DEVICES`/`KNOWN_DEVICES` in `tests/regression/runtime/devices.ts` and `tools/nx/device-tests.mjs`, `tools/nx/test-subset.mjs`, `packages/test-support/src/inputs.ts` `PROFILES`/`FIRMWARE.st`/`KIT_AREAS.st`, the `device-halves.test.ts` regex): derive it once from device data (`[acceptance]`).
- The Syntakt emulator daemon builds silently inside a test (`coldDaemon` in `tests/regression/runtime/devices.ts`, `execFileSync`, 1 h timeout): make it a visible build step or an Nx dependency.
- `card-guard.device.test.ts` refusal case: exclude only slot 2's range (split the stock row) so an unrelated stock write cannot be counted; cooldown wording for the UI-pass fallback clock (`storage/card_guard.rs`, `sdk.toml` kind 58).
- AGENTS.md and docs/TESTING.md still say device halves are only `--dt2`/`--dn2`.
- Nx reports "0 failed" for a failing device test when run with `-- -t NAME` (seen on `upload-faults`): a gate that can be green on a failing test.
- `memaudit-kit.ts` `providerBlocks` hand-copies the 52-byte `DKRT_PROVIDERS` record layout: derive it from the ABI or add a host consistency check.
- Syntakt container room: 7.2 KB free of 0x1FFE00 after #682 (main's growth took most of it). Next lever when it runs out: pack more sections as section 7 is.
- Full tier (`mise run test:full`) due for this batch of merges.
- `~/src/digi/digikit-PLAN-write-guard.md` is superseded by `docs/plans/card-write-guard.md` (Em removes it).

## Lanes

`cap-fix` (Em's flash lane, branch `gate/st-safe-mode`, merged), `syntakt-try` and `card-guard` (work merged), `syntakt-fix` (uncommitted leftovers of the stopped boot-markers work): Em removes them.
