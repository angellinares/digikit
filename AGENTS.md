# digikit: agent instructions

Reverse engineering and emulation of the Elektron Digitakt II and Digitone II, with a ColdFire MCF5441x CPU and SHARC+ DSP, for desktop and browser (Wasm).

Use **DT2 OS 1.17** and **DN2 OS 1.12** for analysis, patches, tests and reported addresses. DN2 1.11 remains a patch port for patchkit; the health proof runs on DN2 1.12 and DT2 1.17. Analysis and reported addresses stay on 1.17/1.12. DT2 1.16 and older images are references only: resolve their addresses on the current image before use. Patchkit anchors resolve by hash through `ports/`.

Start with [README.md](README.md) for setup and the newest `docs/handovers/HANDOVER-*.md` for current work. Detailed guides: [layout](docs/LAYOUT.md), [testing](docs/TESTING.md), [regression acceptance](tests/regression/README.md), [instrumentation](docs/INSTRUMENTATION.md), and [findings index](docs/FINDINGS.md).

## Directory map

```text
apps/
  desktop/          Native workbench app and UI
  web/              Browser app and module gallery
packages/
  emulator/         ColdFire/SHARC engines and control daemon
  patchkit/         Firmware patching and module packaging
  control-client/   TypeScript daemon socket client
  workbench-core/   Code shared by the site and the desktop app (src, ui) and the NodeHost
  dk-session/       TypeScript SysEx session layer
  test-support/     Shared test fixtures and helpers
  dkupload/         Rust upload protocol
  dkbs/             Boot screen format, player and authoring CLI
  dksample/         WAV, native sample format and hashing
  dkneeds/          Module resource requirements
  sharc-rig/        SHARC-only call harness on the generated native core (Rust)
  sharc-rig-kit/    TypeScript kit on the rig: machine and effect rigs, conformance cases and report
runtime/            Runtime core, platform modules and digikit menu
services/           Service crates and their loadable .dks modules
modules/            Content modules by kind and module ID (kind/author/name)
sdk/                Module contracts and headers
devices/            Device profiles
ports/              Firmware ports, declarations (fw/) and generated bindings (bindings/)
tests/              Python and native tests by owner
  regression/       TypeScript device acceptance tests
tools/              Analysis, build and development tools
docs/               Guides, findings, plans and handovers
firmware/           Ignored firmware inputs
out/                Ignored generated artifacts and run outputs
```

## Core rules

- Preserve user work and follow session instructions for branches and commits. Commit verified work at useful breaking points; changes to `main` go through a PR.
- Never commit firmware or derived material: `firmware/*.syx`, `out/`, `apps/web/.local`, card images, or users' sample audio.
- Never name, copy or quote the vendor DSP toolchain or its files. Cite public manuals listed in [SHARC sources](docs/sharc/SOURCES.md).
- Put results in `docs/findings/`, one topic per file, indexed from `docs/FINDINGS.md`; handovers describe ongoing work. Marks: **[V]** verified here, **[D]** measured or read once, **[O]** open, **[C]** corrects an earlier claim. Before marking [V], a second agent must check against image bytes. An empty caller list does not prove dead code.
- Before work likely to take more than a day, state payoff and confidence; recommend stopping when they are weak.
- Device facts come from `devices/*.toml` ([device data](docs/design/device-data.md)); code branches on `[capabilities]`, never on a device name. `lint` runs `tools/nx/device-literals.mjs`, which fails when a file's count of device ids differs from its baseline; after removing literals, run `node tools/nx/device-literals.mjs --write`.
- Use static evidence first. Bound emulator runs with `--limit` or `--seconds`. Stop only your own PIDs or run directories; never use `pkill` or `killall` on emulators.
- For performance claims, give the ceiling first, then one paired A/B using `tools/devtools/coupled_ab.py`. Host instruction ratios (`cpu.dsp_thread_insns_per_audio_s`, `sharc_matrix` `insn_ratios_B_over_A`) repeat within 0.02% on a busy host: use them to judge path-length changes, and keep the paired timing A/B as the final check. `tools/devtools/sharc_cells.py` produces these counts, parity and exit tables for two binaries. A generated-core or transpiler change is compared by giving each label its library: build the B library with `verify_build cores` from the B gen dir (or point at one) and pass `--env B:DIGI_SHARC_CORE_LIB_<DEV>=PATH` to `coupled_ab.py`, `sharc_cells.py` or `sharc_matrix.py run`; without it both labels load the same stored core and the tool prints "both labels use core <key>".

## Checks

Tests come in three levels, split at the firmware line ([testing](docs/TESTING.md) "Test levels"):

| Level | Rule | Command |
| --- | --- | --- |
| `test` | Unit: no built artifact beyond the code under test, no firmware, no emulator | `mise run test` (with lint, format and types) |
| `integration` | Real built artifacts across a seam (assembly, wasm, the SHARC rig), no firmware | `mise run test:integration` |
| `e2e` | Boots firmware on the emulator; `dsp: 'sharc'` per test | `mise run test:e2e` |

`mise run test:all` runs all three through `affected` and is the merge gate: run it once before merging and quote its selected and skipped lines in the PR. `mise run test:plan` explains the selection and runs nothing; use it when the selection is unclear. `mise run test:full` runs every target with full inputs, only when Em asks.

Merges run each selected device test on the primary device (DN2) only; DT2 runs for DT2-specific tests and changes, the smoke set and the full tier (`--all-devices`, docs/TESTING.md "Primary device"). Each merge also runs the other-device halves of one of `rotation` (4) rotating slices of the selected files, chosen by the merge base commit.

While iterating, run the named target of the code you changed, nothing wider:

| Work | Iteration check |
| --- | --- |
| TS package or app | `pnpm nx:pilot run <project>:test-host` and `<project>:typecheck` (desktop UI also `@digi/desktop:check:ui`) |
| Rust crate | `pnpm nx:pilot run <project>:rust-tests` |
| Runtime seams | `pnpm nx:pilot run core/runtime:test-assembly` |
| Module DSP | `pnpm nx:pilot run <module-id>:test-dsp`; contract checks `<module-id>:test-dsp-conformance` |
| Web wasm | `pnpm nx:pilot run @digi/web:test-wasm` |
| Python tool | the named pytest file (never a directory) and `mise run lint:py` |
| C code | `mise run fmt:c`; `fmt-check` fails on a difference |
| One device test | `pnpm nx:pilot run <project>:test-device--<file>--dn2`; DT2 at the end |
| Module, UI or runtime by eye | `mise run dk:dev -- ID --device dn2 --keys '...'` (not a proof) |

Rules:

- Never run more than the change needs: no `test:all` while iterating, no test directories, no tier sweeps, no `--skip-nx-cache` to rerun a failure (failures are not cached). When a selection is wider than the change can reach, fix the project inputs and edges instead of running the wide set.
- Do not repeat passed checks without a new change or an unresolved concern. Device runs come at milestones, batched.
- A change that moves, renames or deletes tests proves no loss with the ledger: `mise run test:ledger` before and after, then `--diff`. A change to targets or gate rules also replays `mise run test:plans` and diffs ([testing](docs/TESTING.md) "Test ledger").
- Each assertion sits at the lowest level that can see it. A device test asserts only what the firmware or hardware shows, and its record names that reason.
- Device tests wait on firmware events, view changes or emulated time, never wall time. A flaky test is fixed to wait on an event, never given a longer timeout or a retry.
- Tests test our behaviour: never tooling, task wiring, layout, CLI text, generated-file freshness, constants or data against themselves, or third-party behaviour. Such checks are gate commands.
- A PCM pin is set from a numeric report of the captured signal, never from a hash alone; a change in how a module sounds goes to Em.
- Before changing `cache: true` or a target's inputs, read [testing](docs/TESTING.md) "Nx cache".

The full rules (selection, keys, device test records, helpers, fixtures, fakes) are in [testing](docs/TESTING.md) "Rules for tests and the gate".

## Development and analysis

Iterate with `dk:dev` ([testing](docs/TESTING.md) "Fast iteration"), not with harness runs or fresh boots; run the harness once for the proof. Respect the layers in docs/ARCHITECTURE.md; `mise run check:layers`. Prefer existing tooling and shared helpers over custom runners or wrappers. Use fast unit tests for logic and integration tests for real boundaries. New host/device scenarios use TypeScript/Vitest; analysis, decompilation and devtools use Python. Avoid unrelated refactors.

Code layout: one file per concept, named after the noun it owns (`queue.rs` holds `Queue`; its methods are the verbs). `lib.rs` and `mod.rs` hold only the module doc, `mod` lines and `pub use` exports. When one type's behaviour grows, split it by behaviour into a folder of `impl` blocks (`queue/push.rs`, `queue/drain.rs`). A type two owners share gets its own file named after it; no `types.rs`, `utils.rs`, `common.rs`, `helpers.rs` or `misc.rs`. State is private: no `pub` fields; other code changes state through the owner's methods (`pub(crate)` inside a crate). Unit tests sit beside the code (`#[cfg(test)] mod tests;` with `<file>/tests.rs`); crate-wide tests go in `tests/`. A file over about 400 lines usually holds two concepts. C follows the same rule: one `.c` and `.h` pair per concept.

A PR that adds or changes a tool a developer runs documents its use in the tool's owning doc (commands that work from a clean checkout, expected output) and links it from docs/DEVELOPMENT.md.

The desktop UI and the site keep no module-level state: they build an app object at startup and take the Host, `KeyValue`, `BlobStore`, `WorkerFactory` and `WasmSource` as arguments, so a test gives fakes ([DEVELOPMENT.md](docs/DEVELOPMENT.md) "Host and EmuRpc", "The app object", "WorkerFactory"). oxlint fails `invoke` outside `tauri-host.ts` and `localStorage`, `indexedDB` or `new Worker` outside `storage.ts`, `blob-store.ts` and `workers.ts`. Code below the apps (`packages/`, `modules/`, `tests/regression/`, `tools/`) imports no app: oxlint fails an import of `apps/`, `@digi/web` or `@digi/desktop`.

The emulator hosts (`digi-emud`, `coupled-run`, the app) hold no generated SHARC core: each device's core is a library from the shared store, named by `DIGI_SHARC_CORE_LIB_DN2` / `_DT2`. Every launcher (`native_emu.py`, `coupled.py`, `sharc_cells.py`, `verify_build daemons`, Vitest `coreLibEnv`) provides them; for a hand-run host use `uv run python -m tools.devtools.verify_build cores [--env-out FILE]`. Hosts build into the no-core target dir (`node tools/nx/rust-env.mjs -- cargo ...`); use `--gen` only for what links `sharc-gen` (`sharc-core-lib`, unit tests of `sharc-peer` and `sharc-native`, `sharc-rig`, the browser core). A DT2 run reads the region lists with the `_2` suffix (`SHARC_FAST_REGIONS_2`). Details: [emulator README](packages/emulator/README.md) "Core libraries".

Run Python tools from the repository root as `uv run python -m tools.<owner>.<module>`. Import through `tools`; never modify `sys.path`. Child tools use `[sys.executable, "-m", ...]` with `env=tools.python_env()`. Find tasks with `mise tasks` and options with `mise run TASK -- --help`.

Use existing database helpers before one-off queries: `tools/coldfire/cf.py` and `tools/sharc_dev/sharc.py`. Read dumps first. Ghidra uses one JVM per project and language `68000:BE:32:ColdfireEMAC`; check apparent missing callers with `tools/coldfire/refscan.py`.

SHARC instruction semantics belong only in `tools/sharc_dev/sharc_core/`; trace/run tools are drivers. Changes there or in `tools/sharc_dev/sharc_transpile/`, `tools/sharc_dev/sharc_transpile_infer.py`, or `tools/sharc_dev/sharc_rsgen.py` change `CORE_FINGERPRINT` and require costly regeneration. Back up each generated directory, regenerate DN2 and DT2 using `out/native/{dn2,dt2}-audio/gen/PROVENANCE.txt`, and regenerate the shared core with `mise run gen:core`.

Builds and benchmarks use `tools/devtools/benchlock.py`. `coupled_ab.py`, `native_pgo.py`, `sharc_regionbench.py`, `pk_modcheck` and the scenario runner already take the lock, and the Nx launcher (`pnpm nx:pilot`) takes it for heavy task runs; do not wrap them again (it deadlocks). Launcher outputs in `out/native/target/*/pgo-use` are reserved; experiments use another `DIGI_EMU_PGO_VARIANT`.

## Sub-agents and reports

One agent per step with a self-contained brief: branch, files, exact checks, and named device targets (change -> test), never tags. Resume an agent only for a one-line follow-up; after a rebase or a review round start a fresh agent. Project agents live in `.claude/agents/` (`lane-worker` for implementation lanes, `coder`, `scout`, `reviewer`).

Report contract, at most 200 words: Result (one line); Commits (hashes); Checks (target: pass/fail); Device runs (targets, minutes); Open items. Details belong in commit messages and the PR text. A reviewer reports ranked findings with `file:line` and a failure scenario, at most about 300 words.

Read failures, not logs: use the gate's failure summary or the failing task's error block; never print a whole Nx terminal output or run log.

Wait on firmware events (`packages/dk-session/src/runtime-events.ts`) or emulated time. A flaky timing test is fixed to wait on an event, never given a longer timeout or a retry.

## Worktrees

Use warm lanes (`tools/devtools/lane.sh NAME [BASE]`) for parallel native edits or long measurements; small edits and reading stay in the main tree. Lanes share artifacts and the virtualenv: do not change Python dependencies there. Use a separate dev-server port per lane.
Each lane builds into its own `dist/native-target/` (deleted with the lane; a lane that predates this pays one cold build). Reuse one cargo target per lane: a new target variant name builds cold (10 to 30 minutes), a rebuild takes seconds. Run `cargo check` before a long build. Start a new branch in a warm lane rather than a new lane; a new worktree pays about 25 minutes of cold builds. Remove finished lanes with `tools/devtools/lane.sh --prune` (clean, merged into origin/main, idle 7 days, unused; its ignored `dist/` and `out/` go with it; `--dry-run` first).
