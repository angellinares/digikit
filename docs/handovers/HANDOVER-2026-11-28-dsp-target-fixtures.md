# Handover 2026-11-28 DSP target fixtures

## Status (end of 2026-11-28, uncommitted on `work/shared-dsp-quality`)

The direct runner is integrated and proven on the emulator. Both drafts are applied and reworked; nothing is committed.

- **One native core.** New crate `packages/dsp-fixture` owns the fixture: card staging (`packages/patchkit/src/fixture_card.rs`, the same layout as `pk_devreload prepare_store`; the system package is at `digikit/digikit/system.dksp` of the folder), a content-keyed card cache plus ready pairs under `out/runs/.dsp-fixture-cache/<dev>/` (`Config.snapshot_dir` in the controller; the selection is part of the key; publishing is lock-free by hard link), boot with the 300 ms settle and the `Session.open` ready contract, the scoped RPC allowlist, capture, and publishing (`<take>.wav`, `target-test.json`, `failure.oled`) only into the reserved `out/runs/dsp-target-*` folder. Close and release cancel a boot or capture in flight, and no call holds the state lock across controller I/O.
- **Two hosts, one workload.** `runHostFixture` (`packages/workbench-core/src/audition/host-fixture.ts`) runs over `host.dspQuality.targetFixture`. The TauriHost backs it with in-process commands (`dsp_fixture_*`). The NodeHost backs it with the crate's JSON-lines bin `dsp-fixture` (`packages/workbench-core/src/node/fixture-port.ts`, launched by `tools/devtools/fixture_launch.ts`), the same pattern as dkmidi and dkbulk. `wb module fixture-test` has no fixture logic of its own. `pk_devreload` and `target_test_fixture.ts` are out of the fixture path. Sample-pool staging is browser-safe (`audition/sample-pool.ts`, wasm from `firmware.sampleWasm`).
- **Emulator proof (final code).** `out/runs/ascend-final-1` (DN2 1.12, send 0→112→0 restored, 53 s), `shot-final-1` (DN2, sample pool, 28 s), `master-final-1` (DT2 1.17, master effect with a baseline boot, 33 s), all warm. A SIGINT mid-run leaves a fail report with the steps so far and `failure.oled`, with no private dirs or processes left behind. Not yet clicked in the app: the Tauri glue and the webview are type-checked and host-tested only, as there is no app E2E.
- **Checks run.** `cargo check`/`test`/`fmt` for dsp-fixture and digiemu-desktop; `@digi/workbench-core` and `@digi/desktop` test-host, typecheck and check:ui; prettier and oxlint on touched files. No merge gate yet. The device-literals baseline already differs at HEAD and needs `--write` with the commit. Coordinate a gate slot with the testing-coordinator session first.
- **Known low items.** `publish.rs` `write_new` is create_new followed by a write (a failed write leaves a partial file; same as the old CLI). The app needs `DIGI_SHARC_CORE_LIB_<DEV>`, which `mise run workbench` (`native_emu.py` `core_library_env`) provides; `prepare` fails early with a message otherwise.

- **Later the same day (committed).** Target scenarios use the rig's check vocabulary, evaluated natively by `dsp-quality` (`7253c95a0`). They can also declare a `[stimulus]`, played as a MIDI note on Track 1 with AMP HOLD and a long gate. The probe for it is the thin fixture `test/sine-hold` (no 2 s end). ASCEND's sideband `tone-fit` passes on a 9 s tone: present 0.28/0.24 of dry and opposite 0.08/0.04 on DN2/DT2 (`out/runs/ascend-sustain-final-{dn2,dt2}`). The capture limit is 10 s (`dkaudio::LIMIT`). Plan: [audio-qa](../plans/audio-qa.md). Its layers beyond these checks are parked until Em asks.
- **Open.**
  - `mise run module:check test/sine` (and `test/sine-hold`) fails in its commit stage, with the module stuck in `DSP_LOADING`. This tree has the failure for the unchanged `test/sine`, so it is not caused by the stimulus work; investigate before the merge gate.
  - `runtime/core/tests/live.device.test.ts` keeps its own AMP CC table; the registry now has `amp_hold` and `amp_decay`.
  - The USB stimulus path is wired but untested.
- **Next session: USB only.** Turn the spike's draft test into the shared create, save and restore flow over `digikit/remote` (below). The user picks the free slot until occupancy can be read over USB. Then hand it to Em for hardware.

### Hardware-proven (2026-11-29, Em's Digitone II, DN2 1.12)

The full USB target test passes on real hardware, all 10 ASCEND checks. It saves the user's project, runs CREATE NEW, plays a 21 s held MIDI note dry and wet over USB audio, and checks the sideband against the measured dry frequency (robust to device and host clock drift). It then loads the user's project back automatically, answering the device's dialogs only after reading their text (finding 168), and discards the test project; "Keep the test project" is optional. Also in that commit:
- **Module preflight:** installs and enables missing modules with the user's OK.
- **Audio:** recording uses the footer's target-driven USB audio.
- **Reports:** USB runs publish `target-test.json` and the WAVs to `out/runs/dsp-target-*`.
- **Boot confirmation:** after a flash it uses INFO's boot report, so the debug module isn't needed.
- **Transfer:** offers "Add to boot selection and restart" (a merged SELECT; `wb transfer install --restart` now merges, `--replace-selection` restores the old behaviour).

**Open:**
- Sample-pool machines with `--project-flow` on the emulator: `digikit/remote` STATE and `test/track-select` share 0x3e.
- Why a live Load returned −73 although the `fx` service was on the card. Likely a stale service file; revisit together with the other session's service hot reload.
- Finding 168 facts are [D] until a second check against image bytes.
- Merge-gate prerequisites: the pre-existing oxlint error at `apps/desktop/ui/src/dsp/Audition.tsx` (`components-return-once`) and `module:check test/sine` stuck in `DSP_LOADING`. Coordinate a gate slot with session digitakt2-4e.
- Syntakt: machine selection waits on that session's SETUP support (their finding 166).

### USB project flow: committed in `ff1727822` (2026-11-29)

The review findings below are fixed closed-loop on [finding 168](../findings/168-project-flow-observability.md). A second review found no data-loss risk, and
its four follow-ups are fixed. ASCEND now fits two whole sweep turns (capture limit 24 s). Next: Em's hardware run. After that, a merge gate (first fix
the pre-existing oxlint error in `apps/desktop/ui/src/dsp/Audition.tsx:93`, `components-return-once`, and check `module:check test/sine`). Open: sample-pool
machines and the flow (`digikit/remote` STATE and `test/track-select` share 0x3e).

### USB project flow (2026-11-29, history)

- **Built:** `packages/workbench-core/src/audition/{project-panel,test-project}.ts`, wired into the guided runner, the UI (test slot, original slot, "I have saved my current project") and the fixture (`wb module fixture-test MODULE --device D --project-flow --test-slot 5`). A journal goes through the Host. The spike draft test is deleted. On both emulators the flow steps pass: save-original, preflight, create-new, save-test, A/B, restore with `PROJECT_LOADED`.
- **The review found data-loss risks; fix them before any hardware run:**
  1. A dialog left open by a timeout or abort gets YES from the next step: reset with NO×5 first, and stop on a missing `PROJECT_SAVED`.
  2. The restore walks the LOAD list, loading other projects, and can load the wrong one; the original slot is unchecked.
  3. A blind YES retry.
  4. The journal is not tied to the unit.
  5. CREATE NEW presses DOWN 128 times blind.
  6. "Read from log" can be stale.

  [Finding 168](../findings/168-project-flow-observability.md) gives what makes most of these closed-loop over USB:
  - PEEK reads the transport, the current slot and the slot table with names;
  - `VIEW_CHANGED` tells apart the list, the confirm dialog and the name editor, and an occupied save slot shows the confirm first.

  Rebuild the panel steps on those reads. Refuse an occupied test slot from the slot table, read the original slot instead of
  asking, check that the transport is stopped, answer NO to any unexpected confirm, and compute list positions from the slot table.
- **Em's decision on restore:** Em loads the original project and Workbench verifies it with `PROJECT_LOADED(original)`; the journal stays until then. Revisit only if Em wants automation now that occupancy is readable.
- **ASCEND tone-fit depends on timing ([C] corrects `d43dce2c7`):** at the default RATE (0.10 Hz) one sweep turn takes 10 s, so a 9.4 s window catches part of a turn, and the sideband amplitude follows the sweep phase. An extra 7 s wait drops 0.28 to 0.16 with no project flow, and the parameters are identical in both projects (read by peek). Fix: capture whole turns, about 20 s for 2 turns at the default rate (raise `dkaudio::LIMIT` from 10 s), with tone-fit windows of exactly 2 turns. Setting RATE on the device would need encoder writes: ASCEND has no wire settings, and DN2 has no parameter watch.

### Decisions by Em (2026-11-28)

- **Test project: rehearse the USB flow.** The emulator card seeds an original saved project, an empty slot, the modules and the samples. The fixture then creates the test project with the same create, save, verify and restore code that USB uses, instead of booting a prebuilt test project.
- **FX routing: reload plus journal.** A named route is written through a verified seam, then reload, test, restore, reload and verify. Workbench keeps a host-side journal of the original values for recovery after a crash or unplug.

### USB seam map (for the next step)

- **Panel input over USB exists:** `digikit/remote` (KEY 0x38, TURN 0x39, RELEASE 0x3a, STATE 0x3e; experimental on DT2/DN2, hardware-proven only on Syntakt, finding 154). Create, save-as and load, and SETTINGS > FX ROUTING, can be driven with it. Completion is confirmed by `PROJECT_SAVED` (match the slot) and `PROJECT_LOADED`, and the route by `dk.modules()` effect `running`/`saved` after `dk.reload`.
- **Already USB-capable:** `sessionSetup('machine', 1, id)` (SETUP/SETUP_DONE); `dk.list('projects/')` and `.dkp` reads; reload and reloadState.
- **Missing:**
  - Project dirty state over the wire (the service tracks `dirty`, `services/project` bind.rs:140). Until it does, ask for an explicit save or permission.
  - A reliable free-slot check: a stock-only saved slot has no `.dkp`. Confirm on the LOAD PROJECT list before creating.
  - CREATE NEW on a populated card: proven only on an empty card (`panel_script.py:178`). After CREATE NEW, `PROJECT_LOADED` carries no slot.
  - A transport-state read (force stop by remote STOP).
  - The journal itself.
- **Spike result (2026-11-28, DN2 1.12 and DT2 1.17, draft test `services/project/tests/remote-project.device.test.ts`, uncommitted, both halves pass, still has console.log and writes frames to `out/spike/`):**
  - **CREATE NEW over remote: yes.** Key sequence:
    1. SETTINGS(8), YES(10), UP(11) x2, YES opens LOAD PROJECT, with the cursor on the current slot (list: 001, 002 … CREATE NEW).
    2. DOWN(14) to CREATE NEW, then YES.
    3. NO(12) x5 to leave.
    4. `saveProjectAs` on a remote `Ui` (`from: 0`, since the lists open on slot 0 when no slot is current).

    `PROJECT_LOADED` args `[-1, 0, 0, …]` prove a new empty project is current. `PROJECT_SAVED [slot, …]` and `projects/NNN-NEW PROJECT.dkp` prove the save.
  - **Free slot over USB: no.** A stock-saved slot without a `.dkp` still shows as occupied in the stock lists. Occupancy appears only on screen (YES on an occupied slot shows "OVERWRITE '<name>'? Y/N"). The `.dkp` list is only a lower bound on occupied slots. The smallest new seam is a USB read of the stock slot table, or an event or command on occupancy; until then, the user picks the slot.
  - **Card setup:**
    - The card needs `core/input`.
    - Use `digikit/project-manager` to bring in the project service.
    - Do not use `test/project-user`: it registers 0x38 and collides with remote KEY.
- **Next:** drive the stock flows over `digikit/remote` from the shared workload (one code path for emulator and USB), prove it on a disposable emulator card with a saved original project and an empty slot (wrong slot, save/load failure, stopped transport via fakes), then hand it to Em for USB.

Continue in `~/src/digi/digitakt2` on `work/shared-dsp-quality`. The last feature commit is `1e231d45c` (Run reusable DSP fixtures on emulator targets). Its base `c40beb172` shares the native offline rig between CLI and Workbench. The original scope and verification plan are in [Shared DSP quality](../plans/shared-dsp-quality.md).

## Decisions

- **Emulator.** Build a fresh sparse card containing a complete test project, the selected module and dependencies, and any samples. Boot it in a separate controller. Verify the project and module, then record A/B. The open Workbench project requires no inspection or switching. Identical inputs can share a boot cache, with private writable card state for each run.
- **USB.** One click creates and saves a new test project in a free slot and associates it with the selected loaded module. The user does not prepare a scratch slot. Record the original project identity, verify the creation, load and save, and make the new project available by name and slot. Restore the original project and touched device-wide FX values and report any failed restoration. Em will do the physical USB verification after software and emulator validation.
- **Shared runner.** Workbench calls the fixture logic directly through its own `DkSession` and native capture adapter. The CLI calls the same workload. Keep offline SHARC reports independently callable in the existing Rust library. Use fakes for orchestration, scoped assembly/contract checks where artifacts meet, and the smallest relevant emulator proof. Review the integrated diff separately.

## What already works

At `1e231d45c`, DSP → **Run target test** boots a private sparse card with the selected module and configures Track 1 after boot. Workbench invokes the CLI fixture runner under Node for this. `wb module fixture-test MODULE --device DEVICE --out DIR --progress` writes `target-test.json`, `dry.wav` and `wet.wav`. It supports send FX, a master-effect comparison with separate active and baseline boots, and machines including Shot’s sample pool. The guided USB send test observes and restores the actual send amount. USB capture and automatic project setup still need hardware proof. No hardware was operated in this work.

Passing emulator artifacts under `out/runs/` are `ascend-prepared-fixture-4`, `freqshift-prepared-fixture-1`, `shot-prepared-fixture-1` on DN2 OS 1.12, and `master-prepared-fixture-1` on DT2 OS 1.17. ASCEND verified send `0 → 112 → 0`. The first cold boot of a fixture can take minutes. Avoid concurrent cold boots against the same firmware when measuring progress, since they can wait on the same boot lock.

## Direct Workbench integration

Two unapplied drafts based on `1e231d45c` are saved in the checkout’s ignored output folder. Apply selectively after review:

```sh
git apply --check out/handovers/dsp-target-fixtures/portable.patch out/handovers/dsp-target-fixtures/native.patch
```

- `portable.patch` extracts `runPreparedFixture` into `packages/workbench-core/src/audition/prepared-fixture.ts` and adapts the CLI. The worker passed TypeScript and Prettier checks and a fake safe-mode/cleanup smoke check. Keep the CLI’s optional failure frame or add a phase-scoped diagnostic callback if useful. The draft omits that artifact because the old callback wrote it before the phase closed.
- `native.patch` replaces the desktop’s Node subprocess with a private controller, native card construction, and reusable Patchkit service resolution. The worker passed `cargo check --offline -p digiemu-desktop --features sharc` in a scratch source mirror. No native fixture was booted. The draft exposes `dsp_fixture_prepare`, `open`, `rpc`, `capture_start`, `capture_finish`, `close`, and `release`, all with the `dsp_fixture_` prefix. PCM is the existing raw stereo f32le IPC response.
- Integrate the two patches, then wire `apps/desktop/ui/src/host/tauri-host.ts` to the shared runner. Build a fixture-only `DkSession` over the scoped RPC methods and the existing emulated clock. Keep capture and sample staging behind host adapters. Publish the JSON and WAVs against the native run reservation rather than letting the UI choose arbitrary artifact paths. Preserve partial takes and release each phase and the run in failure paths. Check cancellation and a bounded capture wait. The native draft opens the controller directly in free mode. The current CLI allowed 300 ms of emulated settle before connecting, so confirm the direct path has equivalent readiness.
- Fast proof: fake host cancellation, partial output and cleanup, focused Workbench host/UI tests, desktop Rust check, then ASCEND on one private emulator through the actual desktop path. Reuse Shot to prove sample staging and the gain fixture to prove the baseline boot when those seams change.

## Project seeding and USB

The [sparse-card format](../SAMPLES.md#folder-contract) accepts `.mmcfs/projects/NNNN.bin` for saved slots and `.mmcfs/boot/SSSSSS.bin` for boot copies alongside `digikit/` packages. The stock pool test waits for firmware to load samples from its card project in `tests/regression/runtime/stock-pool-borrow.test.ts`. Reuse that card-building machinery for a complete emulator fixture. Keep project/sample references consistent with the card’s sample IDs. The two draft patches provide an isolated launch path, and a reproducible complete seeded project still needs implementation and proof.

For the hardware path, read [project service design](../design/digikit-project.md), [project loader evidence](../findings/110-project-identity.md), and `services/project/tests/project.device.test.ts`. The tests exercise saving and loading slots via the stock menus with `tests/regression/runtime/project-kit.ts`, including `PROJECT_LOADED` and restoration of the module’s project settings. The current Project Manager exposes read-only current/list/get. The `.dkp` companion describes digikit state and module references. Stock project bytes belong to the firmware. USB can use the existing sample/module transports and the stock project flow, with verified identity and completion at each mutation. A production project creation/load command or equivalent verified panel adapter is still open. Prove against a disposable emulator card containing a saved original project and an empty slot. Check wrong slot, save/load failure and stopped transport with fakes or fixture tests. If detecting unsaved state remains unresolved, the USB workflow must get an explicit save or permission to leave before changing the active project.

FX route and send keys are currently device-wide. Read `services/fx/src/fxsend/` and `packages/workbench-core/src/audition/effect-target-test.ts`. `DkSession.modules()` reads saved and running route per effect. The existing guided runner verifies Track 1 send changes with the parameter observer. A production writable named-route seam is still open. Scope it by module/effect identity and verify the previous and new route, then restore and verify. A saved test project’s module reference is separate from these device-wide values. Record the intended test settings with the project/run so Workbench can reapply them when reopening the test setup.

## Effort and handoff order

Start by integrating the direct runner and proving private boot, A/B, artifact publication and cleanup. Budget one focused session for that. A complete seeded project is another focused pass if the existing fixture supplies compatible stock project data. USB project creation and named routing are the larger unknowns. The tests show the stock flow, but there is no verified host mutation contract yet. Budget a separate session to choose the narrow control seam and prove it in the emulator. Allow more if it needs new firmware bindings. Leave actual USB verification to Em and run the affected merge gate before merging.
