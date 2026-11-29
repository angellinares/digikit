# Handover 2026-11-20: extension model, live modules, project service, restructure plan

Start from this file, then `docs/plans/extension-model.md` section 6 (status table), `docs/plans/digikit-project.md` + `docs/design/digikit-project.md`, `docs/plans/port-file.md`, `docs/design/taxonomy.md`.

## Merged (2026-11-19/20)

#614 validators · #615 E0c · #616 digi-control 17->18 · #617 port-file plan · #618 LFO shapes · #619 Transfer bind error · #621 port-file PR1 · #622 Python tests · #623 E5 machine hot reload · #624 tests wait on firmware state · #625 assembly flake · #626 E6c · #627 taxonomy · #628 samples contract · #629 E5c-1 live load/unload · #630 test_devreload · #631 shot-live-dt2 pin · #632 port-file PR2+PR3 · #633 wb/transfer pack the services, ABI refusal shows both fingerprints · #634 E5c-2 MODULES applies live · #635/#636/#638 project service architecture, step 2 design, design doc, finding 110 sections 4-5 · #637 E5b effects live + test-pyramid moves · #639 lane P (contract case 12b, unit tests for live state and counters, device cuts) · #640 E6e item 1 (crate dkrt-svc-bitmap; objdiff identical) · #641 port-file PR4 (one lfo.dks for all devices, SLOTS device mask, SVC_ABI moved) · #642 E5d machines (absent machine reads MISSING and plays silence; placeholders give way) · #643 dk-session boot wait follows the boot identity.

Main: 990bde7bc. Open PRs: none.

## In flight

- **Project service** on branch `svc/project` (lane `~/src/digi/lanes/wb-tags`, rebased on main 990bde7bc, 11 commits, clean tree, NOT pushed, no device runs yet). Built and host-green (`test:changed`, `core/runtime:test-assembly` 26, runtime rust-tests 434, `check:layers`, objects-check):
  - Service crate `modules/core/services/project` (`.dkp` codec on the settings-record codec, engine with load/save/rename/two-file rule/archive/paste copy, queue with retry and the 30 s deferred event), hooks in `devices/fw/project.toml` (one `hooks.s` for both devices), exports `dk_project_current` / `dk_project_status` for project-manager, `service!` gained `tick =`, runtime 0.11.0, SVC_ABI regenerated, log kinds 48-51.
  - **Project overlay** in the runtime (`project_scope.rs`, called from `settings::module_get/put/remove`): module keys `<id>/<key>` read the project's value first, write to the record then the project image, remove both; runtime keys stay device scope; no service = record only. No `dk_settings_open_project`, no module events.
  - **Reload rule:** on each install of a project image the service compares old and new images per owner and calls `dkc_project_changed(owner)`; the runtime marks loaded modules that opened settings and `project_scope::poll` live-reloads them one at a time (`dkrt_live(LIVE_RELOAD, path)`), a refusal retried after about 1 s, dropped after 3 tries.
  - **DN2 paste:** new anchor kind `cf_call` in `port_resolve.py` (caller hash + offset of a `jsr` gives the callee); the paste job callback has one strict hash on both devices, call at +0x16; DT2 1.17, DN2 1.12 and DN2 1.11 resolve; DN2 1.12 paste at `0x400f6e6a` with the same check value as DT2; marked [D], needs a second-agent byte check before [V].
  - **Contract suite:** new `Fixture::survives` (a view ignored by the back-at-start comparisons); the project fixture declares the image digest as surviving; the four other fixtures `survives: None`; the suite passes for the project service.
  - Tests: 14 codec/name, 28 service, 1 contract, 5 `project_scope`, 3 overlay in `settings.rs`, 3 assembly cases; the fixture `test/project-user` is a plain `dk_settings` user. Docs overwritten: design and plan `digikit-project.md`, `digikit-store.md`, `taxonomy.md`.
  - Open: new project vs save-as decided by the live-mirror stamp (unproven on device); the ignored-file toast not built; the rename-stamp question.
  - Next for it: an independent review (incl. `cf_call` and the overlay's write order), the second-agent byte check of the DN2 paste site, steps 5-7 (sample pool lists now come for free through the overlay — check what remains of step 5; the missing-module warning and load offer in digikit-menu; device tests: save/load/archive/paste, a plain stock project untouched, the reload of a module whose settings differ, the rename-stamp check), device proof, PR.
- Hook sites (both devices, plain copies, check = first 8 bytes of sha256): slot setter DT2 `0x400c11ca` / DN2 `0x400bb7fa`; save exit `0x40043b1e` / `0x4004027e`; clear one `0x400a131e` / `0x4009b494`; clear many `0x400a1376` / `0x4009b4ec`; paste DT2 `0x400f548e` (DN2 `0x400f6e6a`: same 57 instructions, no strict-hash pair).

## Decisions (Em), current

- **Order:** finish the feature work first (project service), all green and merged; then a `mise run test:full` baseline; then the restructure as its own phase, proven against that baseline. New work meanwhile uses today's layout and test rules.
- **Project service:**
  - Modules stay unaware of projects, zero module changes. While the project service is loaded, the runtime's settings handle has a project overlay for module-owned keys: read = the project's value if the `.dkp` has one, else the settings record; write = into the project (saved with the stock save) and through to the settings record (a new project starts from the last-used values). Runtime keys (FX routes, selection) stay device scope. On a project load the runtime live-reloads only the modules that opened settings and whose values differ. No `dk_settings_open_project`, no module events.
  - Files `projects/<slot>-<name>.dkp`: the slot is the identity, the stock save stamp checks it, a stock rename renames the file; a project gets a `.dkp` only when there is digikit data; no `.dkp` = nothing happens; stamp mismatch = one warning, ignore; a refused hook = no service, pure stock; playing transport = the project loads as stock, the offer becomes "load on stop".
  - Four hooks per device: slot setter, save exit, clear, paste; no delete or format hook (the store is above the firmware write guard). No orphan `.dkp` is deleted for good: it moves to `projects/archive/<name>-<stamp>.dkp` at the next save into its slot or at a clear; paste copies the source `.dkp`. Later the `.dkp` may hold the Elektron project content, so the archive can rebuild a project.
  - Open firmware fact: does a stock rename keep the save stamp (else hook the rename callback DT2 `0x400a1246` / DN2 `0x4009b3bc`).
  - project-manager (tool module, UI only): later lists `projects/*.dkp` and loads from the list (needs the stock load call facts).
- **E5d:** machines only (merged). An absent machine reads MISSING, is hidden in the selection list, plays silence; a later load restores the sound only. Placeholders give way to real loads (logged `MACHINE_TYPE_EVICTED`, why 1-4). Limit: a boot with no machine module selected loads no machines service, so there an absent machine plays the stock sound (possible follow-up: load the machines service when the sticky map holds numbers). **E5d-fx** (absent effect as an unselectable MISSING entry) is a follow-up after a static firmware check for a disable mechanism (finding 71).
- **E6d API** (custom LFO graphics, after E6e): `dk_lfo_shape_graphic(ctx, key, draw, arg)` in init; canvas `dk_page_canvas_v1` 28 x 15; the module draws normal and time-reversed, the service derives the negated pair; called once at `apply_record`, pixels copied; nonzero return or more than 600 pixel calls keeps the sample tiles. E6e item 2 (one lfo hook source) moved to port step 3.
- **Restructure (E8) and test placement** — architect drafts accepted, details still to confirm in that phase:
  - Pre-PR (byte-manifest tool, Nx plugin without hard-coded `modules/` roots), then E8 (commit 1 renames only; the proof compares the built-object hash and allows only the `source_sha256` line per object; path-holding hash lists compared through the move map), then a test-placement PR, then owner-hash keys (own PR, one A/B).
  - Move map draft: runtime -> `runtime/core`, platform modules -> `runtime/platform/*`, digikit-menu -> `runtime/apps/`, services -> `services/<x>/`, ports -> `ports/`, content modules -> `modules/<kind>/<author>/<name>`; Nx and crate names stay; fixtures, sdk, packages, apps stay.
  - Image code for services is not "service halves" but **plug-in points** with many-to-many users (params: machines, fx, lfo, overdrive; dynreg: machines, fx, lfo; ...). Draft placement `image-modules/{adapters,fixes,proofs,points}`; four calls deferred to the restructure phase: DN2 stereo stays a point; the port's DSP section loads on demand; reservations get a spike only; run the interrupt-site probe. They shrink over port step 3, port-described reservations and U2.
  - Test placement: shared lifecycle cases only in the contract suite (every service runs it, layercheck); fixtures flat, one per feature; device tests with their subject; runtime device tests by area at `runtime/core/tests/<area>/` (no `device/` level); the 8 unrun proofs in `tests/regression/runtime` move to their subjects; layers by target names (unit = rust-tests + test-host, assembly, dsp = test-conformance-rig, device = test-device + test-conformance) mapped in one place with a file-suffix check and one command per layer; no target renames.
  - After E8: rewrite docs/ARCHITECTURE.md (audit notes: wrong "adapter" wording, R2b history to remove, missing port file / services / live jobs / project service / test layers / card layout), LAYOUT.md, the AGENTS.md directory map.
- Older decisions still valid: services hold names only, per-device facts in the port file; U1 no reflash for new hooks; U2 SHARC section in the port file later; U3 step 3 hook routines in the port file; card layout `ports/`, `modules/<kind>/<author>-<name>.dkm`, `projects/`, `data/<module id>/`; runtime growth accepted (port file +4.1 KiB, E5c-1 +3.3 KiB).

## Next, in order

1. Project service: review the branch (above), second byte check of the DN2 paste site, steps 5-7, device proof (DT2 + DN2 subset of the project tests + gate-smoke + gate-pins), PR, merge.
2. Baseline: `mise run test:full` green (one run in a background lane), results recorded.
3. Restructure phase (above), proven by the same full run, equal `nx affected --explain` selections for probe files, byte-identical images and packs.
Later: port step 3 slices (lfo first, with E6e item 2), E5d-fx, E6d, E0a (needs go) -> E7, flash "keep it powered" wait (needs a saved flash log: Log -> Follow on, flash, note when the screen writes and reboots, Save), project-manager list and load, an optional tool that charts per-test durations from every worktree's Nx task history.

## Lanes

`lfo-shapes` (last: fix/e5d-dt2-restart, merged), `ext-model` (last: port/pr4-lfo, merged), `wb-tags` (svc/project, in flight), `docs-plans` (docs branches, merged). `lane/lfo-shapes` has five old commits; Em cleans lanes and branches.

## Lessons

- Review every work item before its device run, and review every removed device assertion against its covering test: reviews caught a silent stock-sound fallback, placeholders starving real loads, contract excuses hiding leaks, a dropped TABLE_BAD check and a lost capacity-leak check.
- The emulator is deterministic: a new boot replays the old boot's first log events. Detect boots by identity (the BOOT_START at seq 1 with the boot record seq), never by log content. #643 fixed the shared boot wait.
- Two boots in a row that end before the stable period (30 s of DSP blocks) start the third in safe mode: wait for `DkrtBootInfo.stable == 1` before a restart in a test; use `waitForBoot`.
- A first passing run of a timing-dependent test is not proof: E5d merged with a DT2 flake. Run new restart tests several times fresh (a throwaway edit defeats the cache) before merging.
- When a device test fails without a clear cause, probe the firmware state at the failure (boot record, log page, status) before guessing.
- Device tests: use `moduleStorePath`, the shared helpers, the `Device` type (no device literals; lower the baseline with `--write`), waits in emulated time or on firmware state.
- PCM checks: compare like with like (a fresh note measured in the same window as the reference), capture longer than the span, true control captures.
- ColdFire: no enum `match` with many arms in device code (jump tables refused by patchkit build).
