# dk:dev in TypeScript

Status: agreed (Em, 2026-12-01); not started. Owner: unassigned.

`mise run dk:dev` is the module and UI edit loop (AGENTS.md "Iteration check"). It runs `tools/patchkit/pk_devreload.py`
(1077 lines). The script keeps its own model of the emulator lifecycle in Python, beside the TypeScript one that tests and the
workbench use: its own run dirs, locks, card store, key parser and kept daemons. Its daemons live until `--stop`, so idle
`digi-emud` processes stay for days. Machine and fx modules boot on every edit. This plan moves dk:dev onto the TypeScript
pieces, reloads content modules through the runtime's own reload, and deletes the Python.

Payoff: one lifecycle model; machine and fx edits without a boot; about 1,500 fewer lines of Python (pk_devreload,
pk_panel and their tests); dk:dev daemons that exit by themselves and test daemons that die with their worker; boots that
restore from the shared snapshot store; text output an agent can read cheaply. Confidence: medium-high; every primitive
exists. Estimate: 2 to 2.5 agent days in four steps.

## What exists

| dk:dev job | Python today (pk_devreload.py) | TypeScript today |
| --- | --- | --- |
| Reload a changed module | the emulator byte swap `dev.reload` (687): UI-layer modules only, written into emulator memory over a saved ready state; machine and fx modules boot | the runtime's own reload, `CMD_RELOAD` (`runtime/core/src/rs/src/package/live_cmds.rs`), through dk-session `reloadModules`, used by `wb transfer install --reload` / `transfer reload` (`tools/devtools/wb_transfer.mjs:94`) on a device or `--emu`: a real unload and load of the whole module, no boot |
| Byte swap for non-module code | `dev.reload` | the same daemon method, called by the workbench: `workbench-core/src/runtime/reload.ts`, `apps/desktop/ui/src/native-runtime.ts:325` (`build: true`) |
| Build changed objects | `patchkit.build_module` Python API (140) | `dev.reload {build: true}` builds stale objects in the controller; `patchkitBinary()` (`test-support/src/rig/patchkit-exec.ts:11`) |
| Start a daemon | `H.Session`, `start` (590) | `spawnDaemon` (`control-client/src/daemon.ts:53`), `test-support/src/emulator/start-emulator.ts:51` |
| Run dir and lock | `run_dir_of` (229), `session_lock` flock (635) | `claimDir` (`test-support/src/emulator/run-claim.ts:264`), `.dirty`, failed-dir rename |
| Card and store with services | `prepare_store`, `store_card`, `pk_services` (266-390) | `cachedCard` (`card-cache.ts:200`), `buildCard` (`card-store.ts:83`), `<leaf>.services.json` from `patchkit services` |
| Key script | `parse_keys` (158), fixed waits | `parseInlineSteps` (`workbench-core/src/calibration/steps.ts:115`), `Ui.tap` / `Ui.turn` with `until` (`test-support/src/rig/ui.ts:63,82`) |
| See what happened | screenshots and a contact sheet (PIL, 202) | `ViewObserver` (`dk-session/src/view-observer.ts`), runtime events (`dk-session/src/runtime-events.ts`); `Session.framePng()` (`session.ts:700`), `oledPng` (`oled-png.ts:8`) |
| Emulator DSP mode | `dsp_mode` from manifests plus `pk_devreload.toml` `zero_dsp_patch_sets` (79-128) | none |
| Kept daemons, reuse, `--stop` | dropped handle (628), `kept_run_dirs` (828), `stop` (811) | none; no idle exit or parent-death handling in `controller.rs` or `daemon.ts` |

Callers: `apps/web/scripts/site-shots.mjs:38` (CLI, reads `out/runs/devreload/dt2/*.png`); `tools/devtools/rt_matrix.py:424`
(imports `run_dir_of` and `connect`, attaches to the kept daemon); `tools/patchkit/pk_panel.py` (imports internals; backs
`dk:menu`, `dk:module`, `dk:ui-demo`, mise-tasks.toml:403-413); `tests/patchkit/test_devreload.py`, `test_panel.py:291`.
No code reads `sheet.png`.

## Design

- **Owner.** `packages/test-support/src/dev/`, one file per noun: `request.ts` (target, store, DSP mode, trace, and the
  request key and run dir), `kept.ts` (find, reuse, stop), `card.ts`, `reload.ts`, `steps.ts` (run a parsed key script),
  `report.ts`. `test-support` already imports `workbench-core` and holds the rig, claims, card cache, snapshot store, `Ui`
  and PNG code, so the dev loop composes both without a new package. The CLI is `tools/devtools/dk-dev.mjs` (the `wb.mjs`
  pattern); `mise run dk:dev` keeps its name and flags, so docs and habits stay valid.
- **Two ways to run.**
  - One shot (scripts and agents): the daemon outlives the CLI so the next call attaches and reloads in seconds, keeps the
    screen and project state, and `rt_matrix` or the workbench can attach. The request key and run dir name stay as today
    (`run-devreload-<dev>-<slug>[+store][+trace]-<dsp>-b<daemon key>`), under a `claimDir` lock. A new controller flag
    `--idle-exit SECS` ends it after 20 minutes with no RPC; `--stop` ends it at once.
  - `--watch` (a person at a terminal): stays in the foreground, holds the daemon, rebuilds and reloads on save; Ctrl-C ends
    both. This is `dk:watch` of docs/plans/sdk-api.md "Dev loop".
- **Test daemons die with their worker.** A second flag, `--exit-with-stdin`: the controller quits when its stdin closes.
  `spawnDaemon` passes a stdin pipe (today `ignore`), so a SIGKILLed vitest worker takes its daemon with it.
- **Reload.** One function, `reload.ts`, chooses by what changed:
  - a content module (machine, fx, tool, UI module): build its `.dkm`, put it on the card through dk-session (the
    `wb transfer install` path), then `reloadModules`: the runtime's real reload of the whole module, the same on the
    emulator and on a device. A refusal (for example the DSP loader cannot release the old module) falls back to a boot,
    and the report says so. `--boot` forces a clean boot.
  - the runtime image, `core/ui` or the digikit menu, which are the runtime itself and not modules it loads: the emulator
    byte swap `dev.reload`, as today.
  - a service: a boot, until docs/plans/digikit-hot-reload.md lands service reload; its path then goes in here.
  - a boot builds, then starts from the shared snapshot store (`DIGI_SNAPSHOT_DIR`), so an unchanged card restores.
  This takes over extension-model item 10 (`CMD_RELOAD` for content modules) for dk:dev. The workbench's Reload button can
  move to the same function afterwards.
- **Steps wait on events.** `parseInlineSteps`, then `Ui.tap` / `Ui.turn` with an `until` on a `ViewObserver` view or a
  runtime event, as device tests do. `wait:MS` stays only as the explicit `{ ms, why }` escape, which
  `tools/nx/fixed-waits.mjs` allows; check the folder against its scan list before the first commit.
- **Output is text first.** `--json` reports the reload or boot outcome and, after each step, the observed view (screen
  or page, focus, values) from `ViewObserver`. A `shot:NAME` step writes one PNG (`framePng` / `oledPng`, 4x) for visual
  work such as the page layout and glyphs of a new machine or fx module. No contact sheet. Glyphs alone are previewed
  without an emulator by `mise run glyphs`.
- **DSP mode.** Which emulator runs (`digi-emud` with the SHARC peer, about 3 cores, or `digi-emud-nodsp`, 1 core) is an
  emulator concern derived from module manifests: a machine or fx module, or an object placed on the DSP, needs the peer.
  The one exception today, optional DSP adapters of core framework modules, becomes a flag on that object in its
  `module.toml` (an SDK schema change in `sdk/` and patchkit). One function in `test-support/src/emulator/` derives the
  mode, for dk:dev, tests and the workbench alike. `pk_devreload.toml` goes. Fallback if the schema change is refused: a
  constant in that function.

## Steps

0. **Daemon lifecycle** (`packages/emulator/control`, `packages/control-client/src/daemon.ts`): `--idle-exit` and
   `--exit-with-stdin`; `spawnDaemon` passes a pipe. Unit tests in the control crate; an integration test that kills a
   parent and sees the daemon exit (`@digi/control-client` integration target). Check open PR #338 (`controller.rs`,
   2026-11-11) first. About 0.5 day.
1. **Dev loop core** (`test-support/src/dev/`, the DSP-mode function and the `module.toml` flag): request and run dir (port
   the `test_devreload.py` naming cases), kept and stop, card, reload, steps, report. Unit tests over fake sessions and temp
   dirs (`@digi/test-support:test-host`). About 1 day.
2. **CLI and task**: `tools/devtools/dk-dev.mjs`, `mise run dk:dev` switched (same flags plus `--json`, `--watch`,
   `--boot`). By eye, on DN2 then DT2: one runtime reload of a machine module (for example `digikit/pluck`), one byte swap of
   `test/ui-demo` or the menu, and one boot, timed against the Python tool before it goes. About 0.5 day.
3. **Callers and deletion**: `site-shots.mjs` calls the TS directly; `dk:menu`, `dk:module`, `dk:ui-demo` become `dk:dev`
   presets in mise-tasks.toml; `rt_matrix.py` (a measurement tool, stays Python) runs `dk:dev --json` and attaches to its
   run dir. Delete `pk_devreload.py`, `pk_devreload.toml`, `pk_panel.py`, `test_devreload.py`, `test_panel.py`, after
   `mise run test:ledger` before and after with `--diff`. Update docs/TESTING.md "Fast iteration",
   docs/MODULE-AUTHORING.md, docs/DEVELOPMENT.md, AGENTS.md's iteration row if the flags change, and the comments that cite
   the Python (`steps.ts:111`, `session.ts:72`, `fixture_card.rs:2`). About 0.5 day.

Proof: the unit and integration tests above; `mise run test`; the step-2 timings; site-shots PNGs byte-equal to the Python
output (taken before deletion); the ledger diff. No device test changes.

## Python lifecycle exit

Agreed with Em, 2026-12-01. Lifecycle, device-I/O and card code that duplicates TypeScript or Rust moves out of Python.
Analysis, measurement and codegen tools stay Python (AGENTS.md) and keep a thin Python transport. Order:

1. **Delete `tools/devtools/upload_bench.py`.** `upload_bench.mjs` replaces it; fix the docs/TOOLS.md reference.
2. **Port `tools/devtools/emu_live.py`** (85 lines). Its callers are TypeScript (`live.vite.config.ts`, `memory_live.mjs`,
   `ui_shots.mjs`); they spawn the daemon through `@digi/control-client` instead.
3. **`wb screen`** replaces `tools/device/dkscreen.py` (the firmware screenshot command; dk-session reads the reply).
   Steps 1 to 3 are one small PR after this one.
4. **`pk_harness.py`, `pk_dkrt*.py`, `pk_services.py`, `tools/emulator/card_check.py`** move with
   docs/plans/python-test-triage.md (test-architecture session); this plan does not duplicate it. The Python gate targets
   (card, smoke, fast-roots, pins, dt2-tone) go with them.
5. **`dkrun` becomes `dk:dev --port`** (see "Later"); **`dklog` becomes `wb log follow` and `wb peek`.** Then
   `tools/device/dkupload.py` and its helpers (`dksettings`, `dktiming`, `modules_reply`, `winmidi`, `dkneeds`) shrink to
   the transport the kept tools use.
6. **The run and card parts of `tools/emulator/native_emu.py`** (`plusdrive_card`, `--daemon`) move to the TS card builder
   and launcher; its build side stays.
7. **`tools/control/digi_client.py`** shrinks to what the kept tools call: spawn, `spawn_coupled`, `spawn_zero`, `connect`,
   `close`/`quit`; `call`, `status`, `step`, `restart`, `load`; `button`, `tap`, `schedule`, `recorded`; `frame`,
   `frame_hash`, `frame_png`, `leds`, `audio`, `pcm_start`, `pcm_report`, `peek32`; `subscribe`, `drain_events`; `oled_png`,
   `EmuError`. It goes once the Python gates no longer list it as an input (step 4).

Stays Python: `dkprobe` (with `dkprobe_run`, `dkprobe_facts`, `dkprobe_seq`), `devprobe`, `dkcardinfo`, `mmon`, `dkproto`,
`devrpc`, `dklog_kinds` (generated), `rt_matrix`, `dual_core_check`, `coupled.py`, `coupled_ab`, `sharc_cells`, `native_pgo`,
`boot_phases`, `os_upgrade_rig`, `pk_modcheck`, `clean_runs`, and the firmware audio checks.

## Later, not in this plan

- `--port SUB` for a real device: the same steps and shots through `digikit/remote` (KEY, TURN) and the stock screenshot
  command, after the real-device checks of docs/plans/remote-control.md (finding 58). The reload part already works there
  (`wb transfer install --reload`).
