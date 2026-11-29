# Handover 2026-11-21: project service merged

Start from this file, then `docs/plans/digikit-project.md` and `docs/design/digikit-project.md`. Older context: `HANDOVER-2026-11-20-ext-model.md` (its decisions on the restructure phase still hold; its "In flight" section is done).

## Merged

#686 project service (merge 3833e1641 on main). #687 fix (merge a72d892be): the shortcuts service, merged on main while #686 was open, had a contract fixture without the new `survives` field, so its tests did not compile; #686's checks never selected `dkrt-svc-shortcuts:rust-tests`. Main checkout pulled to a72d892be.

What it holds:
- `modules/core/services/project/`: per-project module settings and module list in `projects/<menu number 001-128>-<name>.dkp`. Owner types: `ProjectService`, `BoundProject` (binding None / Bound / LoadFailed, start bind), `WorkQueue`, `SlotScan`, pure planners, `TaskRun`, `StoreWriter`, `FileBuffer`, `BusyClock`, `ModuleRestore`.
- Runtime, generic: `settings_overlay.rs`, `settings_reload.rs` (`ReloadQueue`/`ModuleReload`; a playing refusal waits for stop), core imports `dkc_settings_overlay_set`, `dkc_settings_changed`, `dkc_live`, `dkc_live_state`, `dkc_module_path`, `dkc_store_find`, `dkc_selection_add`; service files own store files, I/O jobs and a tick (owner tables sized `REC_MAX`). Runtime 0.11.0. Log kinds PROJECT_* 59-63; IGNORED reasons 1-7.
- Hooks: slot setter, save exit, clear one/many and paste at the function exits (they run on the firmware's BgWorker). Listing records from `MmcFs` (`cf.project.fn.mmcfs`; layout [V]). Anchor kinds `cf_call` (+ offset) and `cf_literal` documented in `docs/PATCHING.md`.
- Step 6 as agreed: modules loaded at save go into the `.dkp`; a project load live-loads listed modules on the card, add only, waits for stop while playing, warns (toast) for missing/refused.
- Sample picker keeps its pool list as `pool.<n>` keys; per-project pool rows removed from `sample_tracks.rs`.
- Device test `core/services/project-tests` (DT2, DN2): boot without slot, save, save as + load with module reload, module restore, rename of the current project, paste + clear.

## Firmware facts learned (in finding 110)

- Paste and clear run on the BgWorker and finish card write + listing refresh inside the job; exit sites [V].
- A menu rename of the current project changes its save stamp (seen on the emulator; the service follows by its binding, no rename hook). A rename of a non-current project keeps it [D].
- The slot byte holds the last persisted slot [D]; the emulator restart does not keep the persisted record, so the first bind at boot has no device test.
- The stock rename of the current project holds the main loop about 1.05 s (device test watchdog 2 s).
- E5d-fx: stock has no effect choice list or greyed-item flag; the absent effect can be shown as `<TAB>: MISSING` in DIGIKIT > FX ROUTES (no hook) [D].

## Decisions (Em), this session

- Runtime names no project concept; modules unaware of projects.
- Automatic add-only module load on project load (replaces the load offer and any menu mark).
- `.dkp` names by menu number 001-128.
- AGENTS.md left unchanged (no new rules for [D] facts or service boot checks).
- Main rule (d4f4bb5eb): the full test run only when Em asks.

## Next

1. Restructure phase (E8) as planned in the 2026-11-20 handover; a full run as a baseline only if Em asks.
2. Follow-ups: a change of `dkrt-test-support` (the shared contract suite) must select the `rust-tests` of every crate that depends on it (#687 was the cost); listing layout constants in the service glue (the port file cannot describe a 16-byte field); SDK prefix read (archive probe reads whole files); UI-task check for `dkc_live`/`dkc_settings_put`; Nx shows ✖ on `core/runtime:build-objects` as a dependency while it succeeds; an emulator "call firmware function" command so device tests start stock operations without menu navigation.
3. Later list unchanged: port step 3 slices, E5d-fx, E6d, E0a -> E7, flash wait, project-manager list and load.

## Lanes and branches

`wb-tags` (svc/project, merged); backup branches `svc/project-backup-2026-11-20` and `svc/project-backup-2026-11-21` there. Em removes lanes and branches.

## Lessons

- A service's `init` and tick never run in host tests: the first emulator boot is their first execution.
- A [D] firmware fact in glue code is a device-time bug waiting: the wrong slot-record object was one agent's read.
- Driving stock menus needs on-screen checks first (`dk:dev` screenshots): cursor start differs per list, dialogs take keys after the service's event, five NO presses reach the main screen.
- Read the full PROJECT_* events in a failure: the test's `ProjectLog.summary` prints them.
