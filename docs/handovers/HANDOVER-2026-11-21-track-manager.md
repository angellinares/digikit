# Handover 2026-11-21: track manager

Start from this file and `docs/plans/track-manager.md` (on branch `feat/track-manager`).

## State

- PR #658 merged into main as d75d9fe51 (2026-11-21). Layout A (large-font names on the manager screen and in the hint) is in. Final proof on the merged branch: shortcuts, track-manager and ui-views device halves on DT2 and DN2, Nx-selected host checks, test-assembly, gen --check.
- Proof: device tests of `sdk-ui-views-tests`, `sdk-ui-zero-tests`, `core/services/shortcuts-tests`, `digikit/track-manager` on DT2 1.17 and DN2 1.12, gate-smoke and gate-pins (60/60) before the main merge; after merging origin/main the Nx-selected host tasks against origin/main and the shortcuts and track-manager halves on both devices (4/4). Full tier belongs to the next batch.
- Red on main, not from this branch: `@digi/web:check` (gallery.wasm.test.ts:158), `rust-clippy` (dkmidi `Range::contains`).
- Finding 155 (key event path, module views, naming screen, key release) is on main. Module command numbers 0x0b-0x0f are reserved for test fixtures (main's debug SETUP took 0x0a). Runtime SDK 0.10.5.
- Sub-branches already merged into it: `feat/track-manager-ui` (lane `lfo-shapes`), `feat/track-manager-module` (lane `emu-companion`). Em removes lanes and branches.

## Decisions (Em, 2026-11-20/21)

- Names in the module's own settings; per project for free once `svc/project` merges. New L3 service `shortcuts`; bindings by `dk_shortcut_add` in init (records), not module.toml. Default [TRK]+[YES] through a hook at the stock key walker entry; on/off from the service tick. 15-character names.
- One key table `[input.keys]` (firmware key indices) and `[input.key_flags]`; main's `[input.view_keys]` removed.
- Stale SETTINGS rows after an unload are no-ops; rows dispatch by module name and row number, so they survive a reload.
- Module command numbers 0x0b-0x0f are reserved for test fixtures.
- Test selection comes from Nx (`mise run test:plan`, `mise run test`, `test:subset` tags), never hand-typed lists; devices only for what the host cannot see.

## Follow-ups (not started)

1. Call the stock SETTINGS rebuild (DT2 0x400a5b04 / DN2 0x4009fbe0, `void f(Menu*)`) from core/ui when its rows change, only while SETTINGS is closed (else pending), then redraw, so a module loaded live for the first time shows its row without a restart. About half a day.
2. Shortcut list and help page from the service's records; rebinding; clash report to the user.
3. Open facts: the firmware key repeat flag bit (bit 3, [O]); per-firmware marks for the DN2 1.11 hook anchor (the generator marks per device).
4. Test selection (for the test-speed / restructure track, not this feature): a runtime or SDK edit selects nearly every device test. Seen here: `test:plan` selected 212 of 225 tasks (38 device files, 14 conformance, 15 rig) for this branch. Causes to measure before fixing: (a) the runtime object is one coarse input of every device test; (b) the service ABI fingerprint covers `DeviceProfile`, so a new device field rebuilt every service object (fx, lfo, machines, samples) that does not use it; (c) committed generated files. Proposed: an analysis of the last ~20 merges (which input widened each selection), then fix the largest cause; a `test:subset --changed` mode that derives tags from the diff; one AGENTS.md paragraph pointing to it.
5. Emulator queue policy: a 1-core zero-DSP test of seconds waited about 40 minutes behind multi-minute 6-job batches of other lanes; letting short zero-DSP runs go first when one core is free would help every lane (test-speed track).
6. Optional for Em: a permission rule that asks before `test:full`, gate-smoke, gate-pins or `test-device-all` runs.

## Lessons

- Look with `dk:dev` before writing a device test: the look found the YES/NO-on-release bug that every static review missed.
- Device tests: wait on events our code emits (add a log kind with the keep flag if needed), compare identities not counts, one behaviour per test; card rigs read events with `ringWatch`.
- The shared emulator queue serves long runs first and needs idle cores; a short zero-DSP test can wait an hour behind another lane's batch.
- The repo hook `agent_guard` blocks commands whose text names the full tier, even inside a PR body string: write such text through a file.
