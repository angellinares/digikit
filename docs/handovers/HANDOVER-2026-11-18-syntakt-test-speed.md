# Handover 2026-11-18 (evening): Syntakt, test speed, PGO

Main is at `0db5b63d8` (PR #607). The main checkout is pulled. Read AGENTS.md first.

## Merged today

| PR | What |
|---|---|
| #604 | Syntakt sample slots (`stock-slots` backend over the MidiRpc Data API, finding 142), Default modules checkbox fix, nx selection hook, analog voices (findings 141/143) |
| #605 | Per-device Nx keys (patchkit dep-info keys, per-device image/daemon keys), stock device identification by MidiRpc Ping (finding 144), container cap 0x1FFE00 plus Syntakt NOR `[protect]` windows (findings 145/146), Syntakt `patch:port` fix, toolchain gate (`DIGI_REQUIRE_TOOLCHAINS`) |
| #606 | One wait implementation in dk-session (emulated time, `waitForRestart`, `BOOT_WAIT_MS` 180 s, FW_READY grace window); one snapshot store shared by all worktrees (`<git common dir>/snap-cache`) |
| #607 | Hotfix: the container cap applies to flash images only (it broke the Syntakt emulator boot with the runtime) |

## Open lanes

- `~/src/digi/lanes/pgo-fast`, commit `7e2f5b3a8`, reviewed and not merged.
  - What it does: builds each instrumented SHARC core library once; a shared instrumented-library store; skips current profiles (`--force` overrides); `perf:pgo` trains dn2 and dt2 only (`both` is optional); per-step timing.
  - Still to do: the timed proof, then a PR. The plan is in `.../scratchpad/pgo-fast/spec.md` section 6: a cold `perf:pgo`, a warm run (both trainings should be skipped), a forced dn2 retrain, the equivalence checks (keys, `check`/`verify`, `llvm-profdata` counts) and a `sharc_cells`/`coupled_ab` A/B.
  - Measured: core-library PGO is worth keeping (DN2 −14% DSP time, DT2 −15%; PCM equal). 256 codegen units is slower than 16; keep 16. A cold instrumented DN2 library builds in about 6 min. Expected retrain: about 20–30 min cold, about 2 min warm (estimates).
- `~/src/digi/lanes/cap-fix` is merged (#607) and can be removed with `git worktree remove ../lanes/cap-fix && git branch -D lane/cap-fix`.
- `docs/findings/147-syntakt-flash-image-size.md` is **uncommitted in the main checkout**. Move it to a lane and fix its section 4 (see below) before committing. Add its line to docs/FINDINGS.md.

## Syntakt: state

Works:
- Samples on a real stock 1.42 unit through `wb`: list, upload, read-back, play after restart, delete. The footer must be sent in its own chunk because of a firmware flaw (finding 142).
- Desktop Transfer against the emulator.
- Analog voices are mapped, and the NOR writers are protected.

Not yet checked on hardware:
- The desktop Transfer page on the stock Syntakt (since #605 it identifies devices by Ping). Run `mise run workbench` from the main checkout, choose the Syntakt's MIDI port under Target, open Transfer → Samples, and expect 64 slots and the restart notice as text.
- `wb --port Syntakt samples ls` without `--device`.

**Cannot be flashed yet, and this blocks the hardware path:**
- The patched Syntakt image does not fit the 2 MiB OS-upgrade stage (cap 2,096,640 bytes).
  - Stock container: 2,029,486 bytes. With patchkit's better aPLib packing, real headroom is about 96 KB.
  - Runtime plus platform add +116 KB stored, which is 20 KB over. The full emulator set is 33 KB over.
- Facts (finding 147, plus a runtime inventory):
  - MAIN is already aPLib-packed, so packing MAIN gains nothing.
  - Section 7 (the peer ColdFire program, 384 KB) is stored RAW and would pack to 264 KB (−120 KB). MAIN streams it raw to the peer at boot (finding 136, peer thread around 0x40082c04).
  - The services are **already out of the runtime** on main: `SERVICES: [ServiceRow; 0]`, and the dkrt-svc crates are dev-dependencies only. Finding 147 section 4, `docs/ARCHITECTURE.md` and the core/runtime README still say "services linked in". Correct them in place.
  - The runtime's 116 KB stored (estimates):

    | Part | Stored |
    |---|---|
    | loader (incl. a 17.5 KB static `LOADER` table) | ~23 KB |
    | card storage | ~11 KB |
    | store catalog | ~9 KB |
    | file manager | ~8.5 KB |
    | commands | ~5.4 KB |
    | imports | ~5.6 KB |
    | fault, safe mode, selection | ~8 KB |
    | fit, abi, plan | ~11 KB |
    | boot, misc | ~10 KB |
    | sha256 | ~4 KB |
    | DSP link | ~3.5 KB |
    | Rust core | ~5 KB |
    | debug, intro | ~3 KB |

    The obvious cuts (file manager to a `.dks`, the DSP link) save only about 12 KB.
- **Recommended next:**
  1. **Static read of the peer-program loader:** can MAIN depack an aPLib section 7 before streaming it to the peer? About 2–4 h, no emulator. If yes, packing section 7 gives about 120 KB of headroom: the whole emulator set fits, with room to grow.
  2. Move the file manager out to a service (runtime hygiene; Em's essentials are the base runtime, menu, module load/unload, crash handling, bootloop protection and safe mode).
  3. Fix the stale docs listed above.

Hardware plan after the image fits:
1. A store guard hook on the eMMC write/erase (finding 145; the stock Data API size field is unbounded): 6–8 h.
2. HEALTH, MEMORY and `dk_input_turn` checked in the emulator.
3. A `device` patch set for the Syntakt.
4. An emulator flash pass: stock, then patched; NOR 0x300000.. (calibration) byte-identical.
5. Hardware: Transfer backup, stock .syx and a MIDI DIN interface at hand, check the STARTUP MENU, a stock restore first, then the patched image.

Also missing:
- Syntakt device-test support: `[acceptance]` cell, device halves, ready snapshot.
- A Syntakt PGO profile (`train --device st`, ColdFire hosts only; about 1–2 h of agent work; measure with an A/B).

## Follow-ups noted (not started)

- `captureNote` (tests/regression/runtime/fx-live.ts): schedule the capture relative to the frame after setup, not at an absolute frame. That also fixes the fx-pages "setup too late" flake.
- Shelved fixed waits: a "settled" harness check (`{drained}` does not cover redraws) and a STORE_FLUSHED event, about 1–2 min per gate. Do them with the next runtime version bump.
- The lfo `:bind` gap: test-only projects that install a service lack `<svc>:bind` (tools/nx/device-tests.mjs ~302). Sent to the session that owns the LFO lane; session digitakt2-92 plans to rebase the ext-model stack.
- `mise run test:full` in a batch lane. Expect one cold pass, because the daemon key changed in #606.
- A testing audit: test level, tests that cannot fail, key completeness via a read tracer, per-test cost, SHARC coupling where it is not needed.

## Lessons

- Check sizes for every device, not only those with acceptance images: the cap broke the Syntakt and no test saw it (#607 adds the test).
- Measure before claiming: the restart "60 s stall" theory was wrong (DN2 restart time is a coupled cold boot), and the 76-min PGO time was mostly cold library builds.
