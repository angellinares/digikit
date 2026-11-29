# Heavy load test on a physical device

`wb heavy-load` loads a device with a large deterministic sample set and drives the stock project menus over USB, while the debug module's heap monitor watches the firmware heap. It runs on hardware only (the emulator fixture for the same set is `tests/regression`).

```sh
node tools/devtools/wb.mjs --port SUB heavy-load [--mib N] [--seed N] [--force-upload] [--discard-current] [--slot N] [--out DIR] [--bulk auto|off|force] [--bulk-bin PATH]
```

- `--port SUB`: part of the device's MIDI port name (required; there is no default so a wrong device is never driven).
- `--mib N`: audio in the set, default 64 (up to 512). `--seed N`: the set's seed, default 1; the same seed and size give the same files on every host.
- `--slot N`: the scratch slot, 1-based (see Scratch project).
- `--force-upload`: send every file. Without it only the files the device lacks or holds with another size or content hash are sent (one listing, compared by name, size and hash); the step reports `uploaded` and `skipped`.
- `--discard-current`: for test devices only; unsaved changes are lost. The project that is current at the start (whatever its slot or name) may also be discarded (NO on "Save before loading", YES on "changes will be lost", or YES on a lone "changes will be lost"). It never overwrites a slot: overwriting stays limited to the scratch slot. One line `discarding unsaved changes of slot N '<name>' (--discard-current)` is logged per discard and the step results in the report list them under `discarded`. Without the flag a dialog over any other project stops the run, and the stop message suggests this flag.
- `--out DIR`: where `report.json` goes, default `out/runs/heavy-load/<timestamp>`.
- `--bulk`: as for `wb samples put`. Without a bulk link the set goes over SysEx, and the command warns that it is slow.

## Needs

- `digikit/remote` and `digikit/debug` loaded (`wb transfer install digikit/remote digikit/debug --restart`). The command refuses and names the missing module otherwise.
- The project service running: a selected module that needs it (the library's carrier). The command checks the loaded modules and, when none is a carrier, stops and names the one to install (`wb transfer install <id> --restart`). Without it no PROJECT_LOADED or PROJECT_SAVED comes.
- Popups and dialogs: their text is read by PEEK, printed (`popup: "LOAD OK"`) and listed in `report.json` under the step that met them (`screens`). LOAD OK, SAVE OK and SUCCESS end a flow; any other popup text stops the run with that text.
- A debug module that has the heap monitor (`HEAP_CHANGED`). The monitor is switched on for the run and put back after (it is transient).
- A device file with `[project_flow]` for the running firmware, a sample store with folders (`DT2`, `DN2`), and at least one saved project besides a free slot to save into.
- `apps/web/public/dksample.wasm` (`mise run wasm:dksample`) and the `dkmidi` / `dkbulk` binaries, as for `wb samples`.
- The device on the main screen. A confirm dialog is answered only over the test's scratch project (below); anything else is never answered: the run presses nothing, stops, names the step, and the report's `screen` says what the device shows.

## Scratch project

The test owns one project, named `NEW PROJECT` (the name editor's default; the name is not typed, and the save step fails if the device names it otherwise). Its slot is chosen at the start from the slot table, never fixed (`scratch-slot.ts`):

1. `out/runs/heavy-load/scratch.json` (`{device, slot, name}`, written after a successful SAVE AS by a previous run) names a slot that still holds `NEW PROJECT`: that slot is reused.
2. Otherwise the highest empty slot is taken, up to slot 101: SAVE AS walks the cursor down one checked key per row from the first row, and a farther walk would not fit the flow's time bound. With no empty slot, or none up to 101, the run stops before pressing anything and says so.
3. `--slot N` (1-based, as shown on the device) overrides both: the slot must be empty or hold `NEW PROJECT`, otherwise the run stops. The walk's time bound follows the slot, so `--slot` may name a slot beyond 101.

Only this project may be discarded (NO on "Save before loading", YES on "changes will be lost") or overwritten (SAVE AS onto its slot), and so may the new project the run itself created before it is saved. If the current project is any other one when a dialog opens, the run stops before anything is discarded. A rerun starts from a clean state: it returns to the main screen, resolves an open dialog under the same policy, and reuses the scratch slot and the uploaded files.

## Scenario

Each step has a result (`pass`, `fail`, or `stall`), a duration, and the lowest free heap the monitor saw during it. The first step that does not pass ends the run; nothing is pressed again after a missing event.

1. prepare: main screen, no late load; read the current project and pick another saved project.
2. upload samples (the set, into the `heavy` folder; files already identical on the device are skipped).
3. create new project (LOAD PROJECT > CREATE NEW).
4. save as the scratch slot (SAVE PROJECT AS the chosen slot).
5. load another project.
6. load the saved project.
7. save the project again (SAVE PROJECT).
8. load the original project (the one that was current at the start).

The scratch project stays on the device, and so does the sample folder (the next run reuses both); remove the folder by hand (`wb samples rm heavy`).

A stall is a step that gives no event or result within its bound: the panel's own event waits (30 s), or the step bound (90 s for a project flow; for the upload at least 10 minutes, longer for a slow link). The report names the step.

Upload-then-save is the flow that stalls in the emulator. This command runs the same order on hardware, so the report shows whether the stall also happens there.

## Report

`report.json` holds the outcome, `stoppedAt` and `skipped` steps, every step's result, duration, detail and error, and:

- `heap`: `minFree`, `minLargest`, `samples`, and the flags `cut` (a sample's walk stopped at its bound: free is a lower bound), `bad` (free lists looked corrupt), `lost` (the log dropped events between reads, so the minimum may be missed).
- `runtime`, `fw_id`, `image_id`, `boot` from INFO. `memorySource` is `null`: this runtime does not report which memory source it took over INFO, and the file says so.

The exit code is 0 when every step passed and 1 otherwise.

## Not covered yet

Assigning pool samples to tracks and loading the pool is a follow-up: the SMP picker path needs the `digikit/shot` machine and a pool status read that only a test module provides today. The heavy project here has no pool samples assigned, so the load is on the sample store and the project flows, not on a loaded pool.

## Owners

`packages/workbench-core/src/audition/`: `heavy-samples.ts` (the pure generator, shared with the emulator fixture), `heavy-upload.ts`, `heavy-heap.ts`, `heavy-load.ts` (runner and report), `heavy-scenario.ts` (steps). `tools/devtools/wb_heavy.mjs` connects them to a session. Unit tests: `packages/workbench-core/tests/heavy-*.test.ts`. Nothing here has run on a device yet.
