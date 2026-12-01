# Developing digikit

The details behind the [README](../README.md): firmware files, the emulator and its options, tests, analysis tools and the repository
layout. For modules see [MODULE-AUTHORING.md](MODULE-AUTHORING.md) and [PATCHING.md](PATCHING.md); for tests [TESTING.md](TESTING.md).

For version ownership and preview/apply commands, see [Releasing digikit](RELEASING.md).

## Firmware files

Modules and patchkit target Digitakt II 1.17 and Digitone II 1.12. The emulator runs
these two by default. It also runs 1.16 and 1.11, which most earlier analysis used.
1.15C and 1.10E are kept for old analysis. Get the `.syx` files from Elektron's support
site for your device; the repository never includes them.

| device | version | file | sha256 |
| --- | --- | --- | --- |
| Digitakt II | 1.17 | `Digitakt_II_OS1.17.syx` | `26c22f6652625ac2cfd47f7ee970d388ed8b6427dae3563c0a6a2f2d334350d5` |
| Digitone II | 1.12 | `Digitone_II_OS1.12.syx` | `7e5b8a733d4ab1fdf7e5d22757f7d8eddaa3cbf71d0858874a791844c02ceb35` |
| Digitakt II | 1.16 | `Digitakt_II_OS1.16.syx` | `278541e466edcd77d6b3e018a91fb90185932d3c7de224dd3e68294dddf3a9ec` |
| Digitone II | 1.11 | `Digitone_II_OS1.11.syx` | `2af43e65e3d8390b41c9f66222620f8cce027d73ed87db00c80b440f628472e0` |
| Digitakt II | 1.15C | `Digitakt_II_OS1.15C.syx` | `62d588456e47194bd56dfee9568fb9dd4521c4ff1e8b5427eb461355532e8c6c` |
| Digitone II | 1.10E | `Digitone_II_OS1.10E.syx` | `9881ee5ca4624be2b833e5eb94e294f2f8425371e6729781baccd1c256cac504` |

Put the files in `firmware/`, or set `DIGI_FIRMWARE_DIR` to the folder that holds them (`tools/firmware/config.py`).
`firmware/README.md` lists the images and their SHA-256 values. `DIGI_EMU_SYX`
(Digitone II) and `DIGI_EMU_SYX_DT2` (Digitakt II) override the paths.

## Setup

You need [mise](https://mise.jdx.dev/) (it installs the pinned Rust and pnpm) and
[uv](https://docs.astral.sh/uv/) (Python 3.12).

```sh
mise install
mise run setup      # uv sync, pnpm install
```

`mise tasks` lists every task.

## Review DSP reports in Workbench

After preparing the native rig as described in the [DSP quality guide](INSTRUMENTATION.md#report-a-modules-declarative-dsp-checks), run this from the checkout root.

```sh
mise run wb:cli -- module quality digikit/freqshift --emit json,html --out out/runs/shift-quality
```

1. Open the desktop Workbench and choose **DSP → Open report folder**. Select `out/runs/shift-quality`, which contains `quality.json`.
2. Expand a rig case and check to see its observed and expected values. In **Listening comparisons**, press Play and switch between A and B at the same playback position. The runner exports a repeatable comparison with each report. Use `--comparison PATH/TO/comparison.json` to add a previous comparison. Keep `quality-media/` with the report for WAV playback and the RMS envelope.
3. To generate fresh declarative rig evidence from a configured checkout, choose a machine or effect from the DSP module picker and click **Run rig report**. The picker lists source machines and effects. Running a rig report requires `tests/rig/*.toml` cases. Use **Refresh modules** after adding one. The report opens even when its checks fail.
4. To install a built module, choose **Install .dkm in Transfer** and select the package and target in Transfer.

Choose **Emulator** and click **Run target test** in **Target fixture** to boot a private
card with the selected module, capture its firmware-routed audio, and audition the resulting
WAVs. The fixture uses the loaded emulator's device profile or the device you choose in DSP.
See [target fixtures and USB target tests](MODULE-AUTHORING.md#test-a-module-in-an-emulator-fixture).

Selecting a module opens its newest report under `out/runs` when you have no report open for it. Use **Report** to select an earlier run. **Open report folder** can import a report from anywhere, and a saved session can restore its selected report.

For **ASCEND**, **Run rig report** runs the shared FX baseline and the module-specific checks, then renders the configured percussion A/B. Open **Listening comparisons** to switch between takes at the same playback position, view the RMS plot, or save either WAV. The rig uses its own device profiles and seeded input. The target picker controls live audition and transfer. [Native rig CLI and preview configuration](INSTRUMENTATION.md#render-a-configured-preview-with-the-native-rig)

During a native run, Workbench shows each phase and fills in case verdicts and nested measurements as they become available. Long cases show block progress. You can browse another module while the run continues and return to its live view. The new report opens for that module after the files are ready.

For a firmware-routed audition, start the desktop with `mise run workbench`. Select a running DSP-enabled emulator or a MIDI device with Remote Control enabled. In a scratch project with the transport stopped and recording off, prepare a sound on Track 1 and configure the loaded effect as a send. Select the effect in **DSP**. For a MIDI target, choose its stereo **USB audio input**. Confirm the scratch setup, set the Track 1 send to zero, and click **Record Dry**. Keep the same sound, set the desired send amount on the target, then return to **DSP** and click **Record Wet**. Use **A · Dry** and **B · Wet** to compare at the same playback position. **Save WAV** exports each take as a stereo 48 kHz float WAV.

## Extract the firmware

```sh
uv run python -m tools.firmware.extract firmware/Digitone_II_OS1.12.syx -o out/sections/dn2-1.12
uv run python -m tools.firmware.extract firmware/Digitakt_II_OS1.17.syx -o out/sections/dt2-1.17
```

Keep each firmware in its own directory (`out/sections/dt2-1.17`, ...): the analysis
tools find images by these names. A sections directory records the SHA-256 of its
`.syx` in `out/sections/<image>/.source-sha256`, and the tools refuse to mix firmwares. Compare it with
`shasum -a 256 <the .syx>` before you trust a run.

## Ready states

The native emulator starts from a ready state: ColdFire booted to the main screen, DSP
running. Build it from the `.syx` alone:

```sh
mise run emu:ready -- dn2                     # Digitone II 1.12 (about 2 minutes)
mise run emu:ready -- dt2 [--card-image IMG]  # Digitakt II 1.17, optionally with a +Drive image
```

It needs the shared core (`mise run gen:core`). The files go to the `[acceptance] ready_dir` directories of the device files (`devices/*.toml`)
(`out/snapshots/<device>-audio-ready-cold-*`), where the patchkit harness and the device tests read them. Git ignores them.

## Desktop emulator

```sh
mise run wb                       # dev loop: tauri dev, Vite on localhost:5174 with hot reload
mise run wb -- FILE.syx           # arguments go straight to the app: load that firmware at start
mise run wb:assets                # build the wasm, ports and services the app reads (wb runs it in the background)
mise run wb:compiler             # the in-app module compiler: gcc-wasm and its SDK inputs (slow when cold)
mise run wb:app                   # production mode: the UI is built into the binary (PGO training, timing)
mise run wasm:dkprof              # only public/dkprof.wasm (`wb` addrmap, module and profile commands load it)
mise run wb:app -- --cf-only --plus-drive DIR firmware/Digitakt_II_OS1.17.syx   # a +Drive folder (default: plus_drive/<device>/; --samples is the same option)
mise run wb:app -- --dsp-patch FILE  # overlay a DSP patch (DN2 audio)
mise run wb:app -- --cf-only      # ColdFire only: no DSP, no audio (a build without the DSP core)
mise run wb -- --no-dsp           # start with the "DSP" tick off: ColdFire only, a peer CPU is replaced by the mailbox responder; the tick turns it on again
mise run icons                   # regenerate the app icons from packages/workbench-core/ui/brand/digikit.svg
```

The brand SVG lives in `packages/workbench-core/ui/brand`: `digikit.svg` in fixed colours for icons, and `digikit-mark.svg` themed through `--mark-*` tokens, used by `DigikitMark` in the app and the site.

`mise run wb` (alias of `workbench`) runs `emu:cores` (Python, only when a core source changed; writes
`out/native/run/cores.json`) and then `tauri dev --release --features repo-modules,sharc,play,cf-profile -- --no-default-features`
directly (without the default `custom-protocol` feature, so the window loads the Vite server instead of a UI built into the
binary). The app sets its own emulator environment (core libraries from `cores.json`, fast tiers from
`config/emulator.json`, peer audio), and an explicitly set variable wins. PGO is used when
`out/native/pgo/both/<triple>/current.profdata` exists (training points it; a stale profile is still used). Plain
`pnpm --filter @digi/desktop dev` works the same once `cores.json` exists. Vite serves the UI with hot reload, including the
workspace packages (their exports point at `src`). A change in the desktop crate makes tauri rebuild and relaunch the app.

The window opens with no emulator. The emulator starts when a firmware is loaded, from the file chooser or by the
"Auto-load firmware" tick with Target = Emulator. At load the app resolves the coupled-audio inputs of the device from
`[acceptance].ready_dir` in `devices/*.toml` (`DIGI_EMU_READY_DIR` or `DIGI_EMU_READY_DIR_<DEV>` override it). A missing or
mismatched ready set reports `mise run emu:ready -- <dev>` and the load runs ColdFire-only.

The assets (Nx `@digi/desktop:wb-assets`: the patchkit wasm, ports, services and the module toolchain, gcc-wasm) build in the
background. The marker `out/native/run/wb-assets.pending` exists while they build, and the log is
`out/native/run/wb-assets.log`. The module compiler is resolved at the first module build, not at startup: while the marker
exists the build waits for the toolchain (progress text "Waiting for the module compiler to finish building", at most 30
minutes, `assets_building` in `apps/desktop/src-tauri/src/toolchain.rs`) and then goes on. `--no-assets` skips the build; a
module build then fails with "run `mise run wb:compiler`".

`mise run wb:app` is the old launch through `tools/emulator/native_emu.py` and `workbench:inputs`. `mise run workbench:inputs` builds the desktop UI in `apps/desktop/ui/dist`, the Patchkit, upload and sample Wasm
files in `apps/web/public`, the port files in `dist/ports`, the production services in `dist/modules/<device>` and the
module toolchain. The system package for card construction and testing (`dist/syspkg/runtime/system.dksp`) is
`pnpm nx:pilot run core/runtime:package`; the desktop builds its own from the committed runtime objects. Nx restores unchanged
artifacts from cache. Desktop Workbench and the native Patchkit CLI link their install package from the checkout's
runtime package and DIGIKIT menu objects. Both drive the actions from `patchkit::syspkg::install_plan` over their own
device sessions. See [Patching](PATCHING.md#patch-a-firmware) for paired firmware and package outputs and
[package-only repair](PATCHING.md#repair-module-support-from-the-command-line).

With the ready inputs present, a firmware loaded in `mise run workbench` plays audio. Without them it
starts the ColdFire-only emulator. If the default firmware file is missing, the desktop window still opens and you can choose a firmware file there. The DSP needs about 1.6 CPU seconds per audio second
([finding 18](findings/18-dsp-performance.md)), so real time is not reached yet.
The +Drive comes from `plus_drive/dt2/` or `plus_drive/dn2/` (git ignores both) when it exists, or from `--plus-drive DIR` (`--samples DIR` is the same option): the launcher builds a card image from the folder and caches it by content ([docs/SAMPLES.md](SAMPLES.md)).
Track N of the DT2 plays file N (sorted by name; more than 16 files wrap around).

**Monitor a USB audio device.** Set the instrument's USB configuration to USB AUDIO/MIDI, choose your headphones or speakers as the computer's default output, and select its MIDI port under Target. In the desktop footer, USB audio defaults to Auto. It opens the stereo input when the MIDI port and audio endpoint uniquely match the same model. For an ambiguous or renamed port, choose the intended input in that menu. Off stops monitoring. Switching to Emulator releases the remote streams. After plugging in an interface or changing the system output, choose Rescan inputs to reopen the route. On macOS, grant microphone access when prompted and choose Rescan inputs. Windows uses the system’s WASAPI input and output devices.

To check the physical audio route, play a pattern and set the two names to the exact input and default output shown by your OS. The opt-in test opens the route twice, checks that both channels carry signal, prints the negotiated rates and peaks, and releases the streams after each pass.

```sh
DIGI_REMOTE_AUDIO_INPUT='Elektron Digitone II' DIGI_REMOTE_AUDIO_OUTPUT='WH-1000XM6' \
  DIGI_REMOTE_AUDIO_REQUIRE_SIGNAL=1 DIGI_REMOTE_AUDIO_SECONDS=10 \
  node tools/nx/rust-env.mjs -- cargo test -p digiemu-desktop hardware_audio_monitor -- --ignored --nocapture
```

**Choose samples (desktop app, Digitakt II).** With the DT2 running, the toolbar's "Choose
samples" button picks a folder. The app sends its top-level `.wav` files to the controller,
which builds the card in process, cold-boots the DT2 with it (about 12 s the first time at
the default fast tier, `build 1 s + boot 12 s` for three files), presses NO on the FILE SYSTEM
OK window and swaps the runtime; the toolbar shows "Building the card", "Booting the Digitakt
II with the card (n%)" and "Card ready". The card and its ready state are cached by a hash of
the firmware and the samples under `<run dir>/cards/<key>/` (default `out/native/run`), so the
same folder restores in well under a second. It needs the DT2 ready inputs (`mise run emu:ready --
dt2` once: the DSP image and `cold-idle.dsp` come from there). The app remembers the last card
(`<run dir>/cards/last.json`) and mounts it again when a DT2 starts without `--card-image`, in
well under a second; the toolbar shows "Samples: NAME (N files)", or "Choose samples to load a
folder of WAVs" when nothing is cached. The app holds no generated core: the launcher builds
the core library of each device into the shared store (first time only, minutes) and passes it as
`DIGI_SHARC_CORE_LIB_<DEV>` (`uv run python -m tools.devtools.verify_build cores` does the same by hand).
To choose the core a library is built from: `SHARC_GEN_DIR_DN2` sets the DN2 core, `SHARC_GEN_DIR_DT2`
sets the DT2 core, and `SHARC_GEN_DIR` sets one core for both devices (the device variable wins).
Without any of them the core registered for the DSP image is used (`out/native/gen-index.json`). The browser shows the button
disabled ("desktop only for now"). Headless: the control socket's `card.load {dir}`,
`card.status`; `uv run python -m tools.emulator.card_check` checks that trigs 1-3 play a 220 Hz sine, an
880 Hz sine and noise from three generated files.

**Audio analyzer (desktop app).** Select a Target and click **Analyzer** beside **Log** in the status bar. Both panels share the same resizable bottom drawer. The analyzer reads stereo PCM from the emulator or the selected remote USB audio input, at the source sample rate before headphone resampling. Scope shows the waveform with an optional rising trigger. Spectrum shows channel levels by frequency and offers peak hold. Click the plot or use the cursor slider’s arrow keys for a reading. Freeze holds the plot and pitch estimate while the peak and RMS meters continue updating. A dash in the F₀ column means the analyzer has no reliable pitch estimate. Switching targets clears the previous trace. Close the drawer to release the observer.

**Log panel (desktop app).** The "Log" button in the status bar, or ⌘J (Ctrl+J on other systems), opens a panel with the events of this window: module reloads and builds, firmware loads, card changes, Transfer runs, emulator resets, and guest faults, stalls and DSP halts. Each entry has a time, a source, one line, and for long output (a compiler log) a ▸ button that shows it in full. The panel has a source filter, "Errors only", "Copy" (the entries shown, with details) and "Clear". It keeps the last 500 entries in memory. It opens by itself for a failed reload or build and for a guest fault, stall or DSP halt; other errors add to the badge on the Log button. The Log is a panel docked along the bottom of the window, full width: the page above it gets smaller, nothing is covered. Drag its top edge to change the height (double click resets it; the height is remembered). Metrics stays a small popover above the status bar. The app polls the controller for stalls and halts once a second, so they can show up to a second late.

The Log records boot reports from the selected target while the window is visible, even with Follow off. The Emulator page shows the safe-mode or core-only reason for the running guest. On the DSP page, that reason explains why selected-target audition is unavailable, and the offline rig remains available.

### workbench-core, the two apps and the command line

`packages/workbench-core` is the code that the site (`apps/web`) and the desktop app (`apps/desktop`) share. The apps import it as `@digi/workbench-core/<path>` with the file extension (`@digi/workbench-core/transfer/app.ts`, `@digi/workbench-core/ui/transfer/TransferPage.tsx`); there is no `@web` alias.

- `src/`: logic and interfaces, no Solid components: `transfer/` and `firmware/` (the `*-core.ts` logic, `TransferEnv` and `FirmwareEnv`, `createTransferApp` and `createFirmwareApp`), `jobs/`, `modules/` (the upload client, needs, fit), `patch/`, `runtime/` (`EmulatorRuntime` and its helpers), `host/` (the `Host` and `EmuRpc` interfaces, `FakeHost`, the MIDI and bulk links over a host group), `storage.ts` (`KeyValue`), `blob-store.ts`, `workers.ts` and `workers-fake.ts`, `wasm-source.ts`, the split-session code and its two workers, `testing/` (the fake flash device) and `node/` (the NodeHost).
- `ui/`: the Solid pages, components and styles that both apps show the same way (Transfer, Firmware, the panel).
- `tests/`: the Vitest project `workbench-core` (`pnpm nx:pilot run @digi/workbench-core:test-host`). The tests of the site-only and desktop-only code stay in the apps.
- What stays in an app is the code that needs the app's platform: the site's WebMIDI, WebUSB, `browserWorkers()` (`apps/web/src/browser-workers.ts`, the only `new Worker`) and Astro pages; the desktop's `TauriHost` (`host/tauri-host.ts`, the only `invoke`), `createNativeRuntime` and its panels.
- The apps do not import each other, and workbench-core imports no app (oxlint `no-restricted-imports`; `pnpm lint` fails it). Code that both need moves into workbench-core.
- Nx: workbench-core is its own project. An edit in `src/` or `ui/` selects its own `test-host` and `typecheck`, the site's `check`, `test-host`, `test-wasm` and `build`, and the desktop's `typecheck`, `check:ui`, `test-host` and `build:ui`; no cargo, wasm-build or device target. An edit in `tests/` selects only its own targets.

`createNodeHost(options)` (`src/node/node-host.ts`) is the `Host` for a command line, so a command runs the workbench's code over the same interfaces as the app: `fs` over `node:fs` (the rules of `local.rs`: one level, folders first, no dot files, no path outside the folder), `library` (`out/modules`), `ports.midi` and `ports.bulk` over the `dkmidi` and `dkbulk` bridge processes, `firmware.patchkitWasm` and `sampleWasm` from `apps/web/public`, and `rpc` over the control socket of a running emulator (`packages/control-client`). A command that needs a window or the app's own emulator session (a dialog, `library.services`, `emu.*`, `firmware.prepare`) fails with `NodeHostUnsupported`. `wb` (`tools/devtools/wb.mjs`) builds one: `wb ports` lists the MIDI ports through `host.ports.midi.ports()`, and the samples commands choose their backend from the device registry (`@digi/devices`, `[storage] samples`), as the desktop's Samples backend does. `wb samples put FILE --slot N` puts one WAV into numbered slot N of a device with sample slots and replaces what the slot holds; without `--slot` the lowest free slot is used and an occupied slot is never overwritten; `wb samples rm NAME` clears the slot that `wb samples ls` lists under that name. Test it with temp folders and stand-in bridge programs (`tests/node-host.test.ts`).

`wb --port SUB heavy-load` runs an automated load test on a physical device (large sample set, project flows, heap monitor): [heavy load test](HEAVY-LOAD.md).

`dkbulk descriptors [ID]` checks the USB descriptors Windows needs for WinUSB on a real device, read-only on macOS and Linux: see [usb-fast](../modules/tool/digikit/usb-fast/README.md) "Windows descriptor check".

### Host and EmuRpc (desktop UI)

The desktop UI never calls Tauri's `invoke`. `packages/workbench-core/src/host/host.ts` types every Tauri command the UI uses, in groups (`fs`, `library`, `ports.midi`, `ports.bulk`, `ports.audio`, `firmware`, `emu`, `shell`), and `rpc` is `EmuRpc`: `call(method, params)` over `emu_call`. `host/tauri-host.ts` is the only module that imports `invoke` (oxlint `no-restricted-imports` fails any other file). The entry in `ui/src/main.tsx` mounts the apps and host supplied by `workbench-environment.ts`; modules take the host (or one group of it) as an argument. The Host types and the fake live in workbench-core; `TauriHost` is the desktop's, and `NodeHost` (above) is the command line's.

Add a command: write the Rust command, then add a method to the group in `host.ts`, its `invoke` line in `tauri-host.ts` and its `leaf(...)` line in `fake-host.ts`. `library.readMaps(device)` returns the address maps (docs/ADDRMAP.md): the ship maps `firmware_prepare` kept for the device's images and the maps beside the `.dkm` files of the library folder; `firmware.dkprofWasm()` returns `dkprof.wasm` (`mise run wasm:dkprof`; loader `ui/src/dkprof-env.ts`), which the Log pane uses to name addresses (the emulator's ship map and symbol addresses come from the controller call `runtime.maps`; the load table is read with PEEK of the debug module through `DkSession.peek`, for the emulator and a device). The emulator session commands (`emu_startup`, `emu_step`, `emu_tap`, `emu_stop`, `emu_audio_status`, `emu_stage_syx`, `emu_save_diagnostics`, `emu_card_*`) are in `host.emu` for `createNativeRuntime`.

Tests use `createFakeHost(replies)` from `host/fake-host.ts`: it records `calls` (command as `group.method`, arguments, order) and answers from `replies` (a value, or a function of the arguments). A command with no reply fails, except the ones that answer nothing (open, close, send, cancel). Examples: `ui/tests/samples-backend.test.ts`, `card-api.test.ts`, `links.test.ts`. The browser preview (`mise run wb:preview`) replaces `@tauri-apps/api/core` with `ui/preview/tauri-mock.ts` behind `TauriHost`.

### Target facade

`packages/workbench-core/src/target-ops/` has `TargetOps { target; store: StoreOps; run: RunOps }`: what the UI asks of the selected target, the emulator or a device. `Host` stays the catalogue of platform services (files, dialogs, ports, firmware, `emu.*`); it does not describe a target.

`store` works the same on both targets. `sessionStoreOps(session)` reads the card store over `DkSession` (INFO, LIST, CAPACITY, MODULES, LOADS, READ, VERIFY). The desktop binds Files and the native pause, resume and reset controls through `targetOps`. A binding belongs to one selection, including when the user leaves and comes back to the same port. It checks that selection around store requests. A target only exposes the run operations its adapter supplies. Run shows the native emulator or the selected MIDI device. The inspector and footer share the selected binding. Hardware CF and DSP readings come from the runtime log’s HEALTH event. When switching ports the Remote panel releases its held keys on the original session first.

Run `mise run wb:preview` and open http://127.0.0.1:5199/. Transfer uses simulated content packs with representative sizes and dependencies. The Firmware page uses patchkit Wasm and the checked-in core objects. For executable content packs and their exact sizes, dependencies and resource requirements, run `mise run wb:preview:real` with the m68k toolchain installed. Both hosts start from the desktop’s HTML and Solid entry point. The preview supplies an environment with simulated MIDI devices, an emulator and a module library. The emulator starts with the simulated runtime loaded and Transfer available. Open Performance for live utilization estimates. Enable DSP block capture before starting a recording to inspect spans, the timeline and per-block costs. Use `?boot=empty` to open the preview without firmware. On Run, choose a MIDI target and press a faceplate key or turn an encoder to see its response on the OLED. Install a module in Transfer and inspect it in Files. Each target retains its own simulated card until you reload the browser tab. Appearance preferences survive a reload.

The default simulated card starts with the settings sample loaded. In the sidebar, select **Modules → Boot settings**, enter a boot value and save. The sample reads the saved value when it next starts. Selecting a different simulated target gives it its own settings. Reloading the browser tab starts a fresh simulation.

A module page is `<module dir>/workbench/index.tsx` with `export default definePage({ id, api: 1, Page })` (`@digi/module-ui`; `Page` is a Solid component that takes `{ client }`). It imports only `@digi/module-ui`, `solid-js` and files of its own module folder; oxlint refuses any other import. The apps give `createModulePageRegistry` (`workbench-core/src/module-ui/module-page-registry.ts`) lazy loaders from Vite `import.meta.glob`: desktop over `modules/*/*/*/workbench/index.tsx`, the preview also over `tests/fixtures/modules/*/workbench/index.tsx`. A loaded module whose page has its id and `api` gets it under the generic settings form; any other module gets the form alone. A new module folder appears in the dev server after HMR.

The sample declaration and page live in `tests/fixtures/modules/settings-a/workbench.toml` and the adjacent `workbench/` directory; the page imports the settings schema that patchkit generates (`patchkit workbench-ts MODDIR --write` writes `workbench/gen/settings.ts`, with the module id and name). A `ModuleChannelFactory` makes the channel of each loaded instance: the device channel over dk-session on a real target (`device-channel-factory.ts`), a memory channel of `@digi/module-ui` (`createMemoryModuleChannel`, with one settings store per simulated target) in the preview (`apps/desktop/ui/preview/module-channels.ts`). The same package decodes the descriptor a device reports; `workbench-core/src/module-ui/device-settings.ts` joins it to a session. A loaded module row in Transfer gets **Open** when the module has a page. Run `pnpm nx:pilot run @digi/desktop:test-host` and `@digi/workbench-core:test-host` to exercise the pages, channels and form state without a browser or device.

Fixture URLs seed specific states for development and screenshots, including `?page=transfer`, `?mode=samples&folder=empty` and `?page=log&log=crash`. After startup the sidebar and target selector work normally. The Samples, Profile and Calibration fixtures simulate their respective backends, and explicit Memory fixtures supply synthetic resource readings.

Appearance is a theme times a palette. A theme (`packages/workbench-core/ui/styles/themes/digikit.css`, `slate.css`) owns structure: typography, sizes, radii and its distinctive component treatments (Slate scopes them under `:root[data-theme='slate']`). A palette (`ui/styles/palettes/<id>.css`, scoped `:root[data-palette='<id>']`) owns the complete set of colour tokens, including `--mark-*`; `amber.css` is also the default on `:root`, so a page without the attribute still has colours. A theme's colour-only rules use tokens, never hex literals; Slate-only roles (`--chrome-*`, `--status-green`, `--status-gold`) have derived defaults in `slate.css` that a palette may override. The desktop settings page picks both (`apps/desktop/ui/src/appearance.ts`; each theme has a default palette: Digikit with Amber, Slate with Violet). Shared component CSS owns layout and consumes role tokens such as `--action`, `--status-ok` and `--meter-machine`. Physical controls take their colors from the device artwork. The site loads Digikit and Amber through `ui/styles/site.css`; the desktop app also imports Slate and every palette in `mount-workbench.tsx`. The desktop preference lives under `digikit.appearance.theme` and `digikit.appearance.palette`; the old `linear` and `cand-*` theme values migrate on load.

In the preview’s Transfer page, hover or focus **2 deps** beside **shot** in the destination pane to see the installed machines and samples services. Run `node tools/devtools/ui_shots.mjs modules-emulator-deps modules-device-deps` against the preview to check both targets and capture their tooltips.

To check an install across Transfer and Files, run `node tools/devtools/ui_shots.mjs workbench-card-roundtrip` against the preview. It checks the new file and removes the module through Transfer.

To check the desktop target switch with fake devices, start the UI preview and run `node tools/devtools/ui_shots.mjs run-target-switch`. The scene opens Remote during an emulator boot, visits Files, and opens the selected device’s Metrics from the footer. It checks the readings and writes a screenshot under `out/runs/ui-shots/`.

`mise run preview-assets` regenerates the README screenshots and the social card (also the README banner) from the preview (`tools/devtools/preview_assets.mjs`, built on `ui_shots.mjs`); usage, outputs and the GitHub social preview upload are in [TESTING.md](TESTING.md) (search "preview-assets").

Host tests can supply `fakeStoreOps` and `demoStore` from `target-ops/fake-store.ts`. In the Workbench preview, Files reads the selected target through the production session store.

### The app object, KeyValue and BlobStore (desktop UI and site)

The Transfer pane, the Firmware page and the target selector keep no module-level state. `createTransferApp(env, { storage, sessions })` (`packages/workbench-core/src/transfer/app.ts`) builds one app from the environment (`TransferEnv`): `app.target` (selected target, its sessions and transports), `app.connection`, `app.jobs`, `app.state` (the Transfer page's signals), `app.backend` and `app.loadLibrary`. `createFirmwareApp(env, transferApp)` (`packages/workbench-core/src/firmware/app.ts`) adds `defaults` (default modules) and `state` (the flash). An entry point builds the apps once and wraps its pages in `<AppProvider app firmware>`; a component takes them with `useTransferApp()` or `useFirmwareApp()` and destructures what it uses. Code that is not a component takes the app (or the part it needs) as an argument.

- Desktop: `createDesktopApps(host)` in `apps/desktop/ui/src/desktop-app.ts`, called by `createWorkbenchEnvironment()`. Both the native and preview entry points call `mountWorkbench(host, apps, options)` to render `WorkbenchShell` inside the app provider.
- Site: `createWebTransferApp()` in `apps/web/src/transfer/web-env.ts` (Transfer) and `createWebFirmwareApp()` in `apps/web/src/firmware/web-env.ts` (Firmware), called by the Astro islands `WebTransfer.tsx` and `WebFirmware.tsx`.
- An environment needs the app it will belong to (its ports and transports call `app.target`, `app.connection`): its factory takes `app: () => TransferApp`, a function because the app is built from the environment.

What an app is given, so that a test gives something else:

- `storage: KeyValue` (`packages/workbench-core/src/storage.ts`): `get`, `set`, `remove` of small strings. `localStorageKeyValue()` is the browser's (every call guarded); `memoryKeyValue(initial)` is the fake (`.data` shows what was written). `remembered(storage, key, parse)` is a signal kept in it.
- `sessions: SessionHub` (`transfer/session-core.ts`): `get(key, transport)`, `drop`, `cancel`. `createSessionHub(make)` makes one `DkSession` per target; `createFakeSessions(make)` (`transfer/fake-app.ts`) makes whatever the test returns and records `made`, `dropped` and `cancelled`.
- `BlobStore` (`packages/workbench-core/src/blob-store.ts`): `get`, `put`, `delete` of bytes. `indexedDbBlobStore(database, objectStore)` is the browser's; `memoryBlobStore()` is the fake. The ready-state cache (`ReadyCache`) and the firmware hand-off (`patch/handoff.ts`) take one.

`createFakeTransferApp({ env, storage, sessions })` (`packages/workbench-core/src/transfer/fake-app.ts`) is the real `createTransferApp` over those fakes and a stub `TransferEnv` that a test overrides in part. Examples: `apps/web/tests/transfer-app.test.ts` (target and session selection, remembered values), `apps/desktop/ui/tests/module-loading.test.ts`, `samples-backend.test.ts`. Only `storage.ts` touches `localStorage`, `blob-store.ts` touches `indexedDB` and `apps/web/src/browser-workers.ts` calls `new Worker` (oxlint `no-restricted-globals`).

### WorkerFactory, WasmSource and the two runtimes

Code that needs a Web Worker takes a `WorkerFactory` (`apps/web/src/workers.ts`): `create(kind)` returns a `WorkerPort` (`postMessage`, `onmessage`, `onerror`, `addEventListener`, `terminate`) for the kind `runtime`, `dsp`, `cf` or `patch`. `browserWorkers()` is the browser's (`apps/web/src/browser-workers.ts`, the only `new Worker` in the apps; oxlint `no-restricted-globals` fails any other); `createFakeWorkers({ runtime: handler })` (`workers-fake.ts`) runs a function of the test instead of a thread: the handler gets each posted message and answers with `worker.reply(data)`; `made` and `posted` show what happened. A worker cannot be given the page's objects, so `patch-worker.ts`, `dsp-worker.ts` and `cf-worker.ts` build what they need from the URL or base in their start message.

Wasm files come from a `WasmSource` (`packages/workbench-core/src/wasm-source.ts`): `bytes(name)` for `patchkit.wasm`, `emulator-core-sharc.wasm` and (desktop only) `dksample.wasm`. The site's is `fetchWasmSource(BASE)` (it also compiles while it downloads); the desktop's is `hostWasmSource(host)` (`desktop-wasm.ts`, over `Host.firmware`); a test gives `memoryWasmSource(files)` and `EMPTY_WASM`. `TransferEnv.wasm` is the Transfer pane's. Where real wasm is not the subject, a test gives a stub of what it does: `PatchKitLike` (`patch/patchkit-core.ts`; `senderKit(wasm, create)` and `createWebFirmwareEnv({ createKit })` take one) and `NeedsLike` (`modules/dkneeds.ts`; `createFakeTransferApp` uses a stub). The tests that need the real wasm stay in `test-wasm` (`*.wasm.test.ts`).

`EmulatorRuntime` (`packages/workbench-core/src/runtime/runtime.ts`) has two implementations that share no code:

- `createNativeRuntime(host, onUpdate)` (`apps/desktop/ui/src/native-runtime.ts`): the controller's session and pump through `Host.emu` and `Host.rpc`; it resolves with `undefined` when `host.emu.inApp()` is false (a plain browser). The Workbench shell composes the desktop emulator through `emulator/emulator.ts`. Its session (`emulator/session.ts`) owns native startup, polling and disposal. The firmware owner (`emulator/firmware.ts`) handles boot, reload and file watching. Test those boundaries with `createFakeHost` in the desktop host suite.
- `browserRuntime(onUpdate, { workers, wasm })`: the worker or the two-worker split session; `browserRuntimeDeps()` (`runtime/browser-deps.ts`) makes the browser's `deps`. Test it with fake workers (`apps/web/tests/browser-runtime.test.ts`).

## Web panel

```sh
pnpm dev                           # build the browser core (WASM) and serve the panel
pnpm build                         # static build; it fails if firmware-derived files would ship
mise run web:wasm                  # only the browser core
mise run web:parity trig1-tap-release   # browser PCM equals native PCM
```
The browser DSP is slow; the browser host is parked on the branch `wip/browser-host`.

## Control socket and the patch loop

```sh
mise run emu:serve                      # headless, paused; serves the control socket
mise run emu:ctl status                 # status, step N, tap CODE, frame out.png, events
uv run python -m tools.control.digi_client inject PATCHED.syx   # hot DSP injection
uv run python -m tools.patchkit.dsp_patch syx firmware/BASE.syx tools/patchkit/dsp_patches/dn2-1.12-master-half.patch OUT.syx
```

`tools/patchkit/dsp_patch.py` edits DSP code or data by SHARC+ address and writes a patched
`.syx`. Control socket reference: [docs/CONTROL.md](CONTROL.md). The protocol design is in [docs/design/emulator-control.md](design/emulator-control.md).

## Scenarios and tests

A scenario is a list of panel inputs (button presses, encoder turns) that the headless
runner plays against a ready state. It reports the PCM hash and level
([tests/scenarios/README.md](../tests/scenarios/README.md)).

```sh
mise run scenario:all         # every DN2 scenario; fails when a pinned PCM hash differs
mise run scenario trig1-taps --wav
```

Test runs print compact output by default; read a failed task with `node tools/nx/failures.mjs <log or project:target>` and use `--verbose` for the full stream ([TESTING.md, "Nx gate"](TESTING.md#nx-gate)). fixed waits in device tests (ratchet, `--write` to lower, `--report`): `node tools/nx/fixed-waits.mjs` ([TESTING.md, "Fixed waits"](TESTING.md#cpu-budget-of-the-gate)); measured minutes per device half of a gate run: `node tools/nx/device-timings.mjs [LOG]` ([TESTING.md, "Device test timings"](TESTING.md#device-test-timings)). what the machine is doing for Nx runs (slots, waiters, locks, other load) and task history across lanes: `mise run status` and `node tools/nx/gate-history.mjs --all-lanes` ([TESTING.md, "Machine status"](TESTING.md#machine-status)). Test levels, layout and all commands are in [docs/TESTING.md](TESTING.md) (the `test` level runs in CI on a clean runner: [TESTING.md, "Test levels"](TESTING.md#test-levels)); what a change selects and why a device test is keyed as it is: [TESTING.md, "Check what a change selects"](TESTING.md#check-what-a-change-selects). The most used:

```sh
mise run test:changed         # while iterating: level test, then the device command the merge gate would select for your change, preflighted, not run (docs/TESTING.md "test:changed")
mise run test                 # level test: lint, format, types, host and Python tests of the affected projects; no builds or devices
mise run test:integration     # level integration: assembly, wasm, rig DSP and Rust integration tests of the affected projects
mise run test:e2e             # level e2e: the device tests of the changed areas plus the smoke set
pnpm test:host                # host Vitest projects; no device
pnpm verify:host              # host lint, format, tests and types
mise run test:all             # the merge gate: every level plus builds and checks of the affected projects
mise run test:subset -- core/runtime-lfo-tests  # the device tests of a project (and of the projects that name it) plus gate-smoke and gate-pins; add --run to run them (docs/TESTING.md "Named device subset")
mise run coverage -- --lang rust --project dkupload   # line coverage of the test level per project as lcov and out/coverage/summary.md; a report, no gate (docs/TESTING.md "Coverage")
uv run python -m tools.devtools.sharc_cells A=BIN B=BIN --state dn2-reset --seconds 3,6   # paired counter runs of two coupled-run binaries: DSP and ColdFire host instructions per audio second, B/A ratios, parity (docs/TESTING.md)
DIGI_TRACE=out/traces/NAME.ndjson pnpm nx:pilot run <device test target>   # records a device test as a semantic trace; DIGI_REPLAY=... replays it offline, tools/devtools/trace_compare.mjs A B compares two (docs/TESTING.md "Semantic traces")
mise run module:check ID      # one module: conformance and its own tests
mise run lfo:report -- digikit/lfo_shapes_1   # output report of an LFO shape module on the emulator: fit error per shape against its table, swing, verdict, SVG plots (sdk/templates/lfo-shape/README.md "Output report")
pnpm nx:pilot run-many -t test-dsp-conformance             # cached machine and effect conformance on the SHARC-only rig
DIGI_RIG_REPORT=1 pnpm exec vitest run --config vitest.host.config.ts --project module-rig modules/machine/fadedlimes/analog/tests/   # verdict, plot.png and wav files for the pinned cases (docs/TESTING.md "Classifying a changed pin")
node tools/devtools/rig_profile.ts digikit/shot --device dn2 --case sample/stereo-fwd-oneshot/note60   # `wb profile report` of one case on the rig: instructions per function and loop (docs/TESTING.md "SHARC-only rig")
```

For offline WAV and JSON exports, use `mise run wb:cli -- module render` and
`mise run wb:cli -- audio compare`. See [Render and compare audio from the CLI](INSTRUMENTATION.md#render-and-compare-audio-from-the-cli).
Use `mise run wb:cli -- module quality` to [report a module's declarative DSP checks](INSTRUMENTATION.md#report-a-modules-declarative-dsp-checks).
To record the same stock Delay test case on a running emulator or a USB device,
use [the DT2 stock Delay reference](INSTRUMENTATION.md#replay-the-dt2-stock-delay-reference).

To reuse an emulator card, firmware choice and captures, see
[Workbench sessions](WORKBENCH-SESSIONS.md). Inspect a saved folder with
`mise run wb:cli -- session inspect FOLDER`.

For a repository move, capture and compare the [byte manifests](TESTING.md#byte-manifests-for-repository-moves).
Before a refactor of targets, helpers or test files, write a [test ledger](TESTING.md#test-ledger) (`mise run test:ledger`, then `-- --after` and `-- --diff`) and diff it afterwards: no case may disappear unexplained.

Pins are valid only for the firmware and ready state they were recorded with.

## Performance and instrumentation

```sh
mise run perf                 # DSP CPU per audio second, tier split, per-function cost ranking
mise run perf:cov             # fast-tier coverage per configuration
```

Method and results: [finding 18](findings/18-dsp-performance.md). Every run tool
writes `out/runs/<scenario-or-kind>/<UTC stamp>/` (report, audio, logs);
[docs/INSTRUMENTATION.md](INSTRUMENTATION.md) lists the output and the switches.
[Profile a DSP module and compare two builds](../sdk/dsp/README.md#profile-a-module-and-compare-two-builds)
for a worked SHARC rig, Workbench and CLI example.
The ColdFire PC probe (`coupled-run --pc-probe`, RPC `pc.probe.set`): [INSTRUMENTATION.md](INSTRUMENTATION.md#pc-probe-coldfire).

## Analysis tools

Use [the firmware query CLI](TOOLS.md#firmware-query-cli-and-the-atlas) for both CPUs.
The query backends are `tools/coldfire/fw_query.py` and `tools/sharc_dev/fw_query.py`.

The [firmware guide](FIRMWARE.md) covers section extraction, database builds,
the output layout, and browser review. DSP decoding uses the public manuals
in [SHARC sources](sharc/SOURCES.md).

### Syntakt main OS and DSP

The firmware query CLI distinguishes the program role from its instruction
set. `--device` and `--firmware` select the release. `--core main|dsp` selects
the program. Syntakt's `[container].cf2` identifies a separate ColdFire
program, while the DT2 and DN2 release profiles identify a SHARC DSP.

Prepare the Syntakt 1.42 main and peer Ghidra dumps following
[the analysis database workflow](findings/70-syntakt-1-42.md#analysis-databases).
From the repository root:

```sh
uv run python -m tools.firmware.extract firmware/Syntakt_OS1.42.syx -o out/sections/st-1.42
uv run python -m tools.coldfire.fw build --device syntakt --firmware 1.42
uv run python -m tools.coldfire.fw fn 0x4000290e --device syntakt --firmware 1.42 --core dsp
uv run python -m tools.coldfire.fw review --device syntakt --firmware 1.42 --core main --all
uv run python -m tools.coldfire.fw review --device syntakt --firmware 1.42 --core dsp --all
```

The build reports separate catalog counts. Inspect the database and HTML
for the core you selected:

| Program | Database | Review page |
| --- | --- | --- |
| Main OS | `out/firmware/st-1.42/main/firmware.sqlite` | `out/firmware/st-1.42/main/review.html` |
| DSP | `out/firmware/st-1.42/dsp/firmware.sqlite` | `out/firmware/st-1.42/dsp/review.html` |

The main OS has the semantic atlas. The DSP catalog includes all recovered
peer functions and uses the peer call graph. Workbench's current ColdFire
symbol import resolves main OS addresses. Browse the DSP database directly or query it with `fw sql --core dsp`.

Register local firmware databases and symbol maps from [desktop Settings](ADDRMAP.md#firmware-symbols-in-desktop-settings).

Usage of the address map (`patchkit pack --addrmap`, `patchkit addr`, `wb addrmap lookup`, DSP names, load table snapshots): [ADDRMAP.md](ADDRMAP.md#usage).
Usage of the object compare for moves of runtime code (`patchkit objdiff OLD NEW`): [PATCHING.md](PATCHING.md#compare-two-objects-after-a-move).
Usage of the register liveness of stock code at a patch site (`tools/coldfire/liveness.py`): [PATCHING.md](PATCHING.md#register-liveness-at-a-hook-site).
Usage of the size gate (`patchkit size`: stored container per device, drop-one per module, runtime object by module, baseline compare): [PATCHING.md](PATCHING.md#size-gate).
Usage of the port file (`patchkit port build|check`, `patchkit:ports`): [PATCHING.md](PATCHING.md#port-file).
Services and the port file (no binding step; `patchkit port build|check|stock`): [PATCHING.md](PATCHING.md#services-and-the-port-file). Which services a module needs (`patchkit services`): [PATCHING.md](PATCHING.md#which-services-a-module-needs).
Usage of Transfer install, restart and delete with services (`mise run transfer`, `wb transfer install --restart`, `wb transfer delete`): [MODULES.md](MODULES.md#install-with-services-from-the-command-line).

Core library store (`verify_build cores`, `tools/devtools/store.py`, shared with the daemon store): [TESTING.md](TESTING.md#core-library-store).
Owner hashes of the runtime object (`patchkit owners`, `objdiff --owners`, `runtime/core/owners.toml`): [TESTING.md](TESTING.md#owner-hashes-patchkit-owners).
The [Pluck test coverage](TESTING.md#pluck-test-coverage) table shows which checks
to run for a DSP, control declaration or loader edit.

Usage of the SDK-surface coverage (`patchkit imports`, `patchkit coverage`, `patchkit:sdk-coverage`): [TESTING.md](TESTING.md#sdk-surface-coverage).
Usage of the module DSP analysis (`wb module analyse`): [packages/dksharc/README.md](../packages/dksharc/README.md#usage).
Usage of profiles (`wb profile report`, `wb profile record`, the peer CPU frame split `wb profile report --peer-frames` ([INSTRUMENTATION.md](INSTRUMENTATION.md#profiles)), the `dk.profile/1` artifact, `wb profile calibrate`: [Calibration](INSTRUMENTATION.md#calibration-wb-profile-calibrate)): [INSTRUMENTATION.md](INSTRUMENTATION.md#profiles). Calibration runs (`wb profile calibrate run`, the step and profile files of `devices/calibration/`): [INSTRUMENTATION.md](INSTRUMENTATION.md#calibration-runs-wb-profile-calibrate-run).

### ColdFire UI candidate review

After building both atlases and their catalogues, generate the complete inventories:

```sh
uv run python -m tools.coldfire.fw review -i dt2-1.17 --core main --all
uv run python -m tools.coldfire.fw review -i dn2-1.12 --core main --all
```

Open `out/firmware/dt2-1.17/main/review.html` or `out/firmware/dn2-1.12/main/review.html` in a browser. Paired links follow this release and core layout. `--all` includes every catalogue row, including anchored functions, small groups and the ungrouped bucket. The page renders only the active group's filtered rows; search also covers tags, existing anchors and labelled SDK uses. An address links directly to its row (`#r-0x...`), revealing it through active filters. Pairs outside the other candidate inventory retain their address and matching evidence without a broken row link.

Each command also writes `out/firmware/<image>/main/exports/review.tsv`, containing the **complete** catalogue, original evidence columns, flattened row/group labels and links to both review pages. This TSV is complete even without `--all`; omitting that option retains the curated visible selection. Curated pages keep omitted rows as lookup data so TSV and paired-device deep links can reveal any catalogue row on demand. `--labels FILE ...` replaces the discovered labels. Labels remain guesses [O] until checked against image bytes; stability, hash uniqueness, pair matches and rule agreement are shown separately.

Groups with review labels use those titles. Otherwise the page shows common
classes for ColdFire and recorded roles, decoder hints, or anchors for SHARC.
The detail panel gives the source of the title. You can search group titles
alongside function names and anchors. Group IDs can change after a catalog build.
To reuse review JSONL after reclustering, pass the previous catalog or review TSV
for the same image and CPU with `--label-catalog FILE`, and the original JSONL
with `--labels FILE ...`. The exporter attaches a group label when the member
addresses match exactly. A label can also carry those addresses as a `members`
array of hex strings in the JSONL. Function labels follow their addresses.

Without Claude's database, Keep/Later/Skip uses local browser storage per firmware image. **Export decisions (JSONL)** saves `dt2-1.17-decisions.jsonl` or `dn2-1.12-decisions.jsonl`; **Import local decisions** merges a previous export for that image. Export before closing if browser storage is unavailable, and before moving or regenerating review files: storage for local files varies by browser. On a published Claude page, the existing database path remains in use; local imports are disabled there.

The **Bitmap candidates** and **Parameter candidates** shortcuts search the existing function names, callees and anchor tags. The catalogue does not contain glyph IDs, glyph previews or bitmap asset metadata, so these are entry points for investigation rather than an asset gallery.

### SHARC candidate review

Follow [Generate a SHARC catalog from a SysEx](FIRMWARE.md#generate-a-sharc-catalog-from-a-syx)
to build a review page and register its symbols in Workbench. The SHARC page
includes every DSP candidate by default. Search by group title, function name,
anchor, role or DSP hint. The label and browser decision workflows above also
apply to SHARC reviews.

## Patching

patchkit applies modules (new machines, parameters, master-bus effects) to your own stock `.syx` and writes a new
`.syx`. Modules hold our code only, never firmware bytes.

```sh
mise run patch:toolchains   # once: pinned ColdFire and SHARC+ toolchains for building modules
mise run patch -- --firmware firmware/Digitakt_II_OS1.17.syx --modules core/fx -o out/patch/fx.syx
mise run patch:inject -- out/patch/fx.syx   # into a running emulator (mise run workbench, or emu:serve)
pnpm dev                                # the gallery at /patch: patch in the browser, nothing is uploaded
```

**Writing a module** (create, build, patch, inject into the running emulator, test, and what modules can do):
[docs/MODULE-AUTHORING.md](MODULE-AUTHORING.md). See [card services with a local API](MODULE-AUTHORING.md#card-services-with-a-local-api) for packing a service and declaring its imports.
[docs/PATCHING.md](PATCHING.md). Manifest reference: [modules/README.md](../modules/README.md). Facts behind it: [findings 01](findings/01-container-and-patching.md),
[02](findings/02-machines-and-parameters.md) and [21](findings/21-patchkit-core.md).

## The WebAssembly module toolchain

The desktop app and the site compile an imported `.dkmod` with the module toolchain as WebAssembly ([plan](plans/module-distribution.md), [finding 160](findings/160-browser-module-compile.md)): `cc1`, `as`, `ld`, `nm` and `objcopy` as wasm32-wasip1, gcc's freestanding headers and the ColdFire libgcc. Nothing is published or downloaded: the toolchain is a cached build target.

- Build: `pnpm nx:pilot run patchkit:gcc-wasm` runs `tools/patchkit/gcc_wasm_build.sh out/gcc-wasm` (pins in `tools/patchkit/gcc-wasm.lock.json`: wasi-sdk per host, gmp, mpfr, mpc, all by sha256; gcc and binutils sources from `tools/patchkit/toolchain/pins.toml`) and `gcc_wasm_pack.sh`, and writes `dist/gcc-wasm/` (the five `.wasm` tools, `include/`, `libgcc-cf54418.a`, `toolchain.json` with the version and hash the compiler keys its build cache on). It needs the native m68k toolchain (`uv run python -m tools.patchkit.pk_toolchains m68k`), because gcc's configure probes its assembler. A cold build takes tens of minutes; the target is cached on the recipe files, the pins and the native toolchain's identity (`tools/patchkit/gcc_wasm_identity.mjs`), so it replays from the local and the shared Nx cache otherwise. The work folder `out/gcc-wasm` keeps finished steps: after a recipe change that must redo a step, delete that step's output there.
- Inputs: `pnpm nx:pilot run patchkit:gcc-wasm-inputs` adds the repository's side of the build (the include folders, `sdk/src`, `sdk/dsp`, gcc's headers and libgcc) as `dist/gcc-wasm-inputs/inputs.bin`.
- Desktop: `mise run wb:compiler` builds both (slow when cold); `@digi/desktop:workbench-inputs`, which `wb:app` runs, depends on `patchkit:gcc-wasm-inputs`; in development the app reads `dist/gcc-wasm/` and `dist/gcc-wasm-inputs/inputs.bin` of the checkout (`apps/desktop/src-tauri/src/toolchain.rs`). `pnpm --filter @digi/desktop build` merges `src-tauri/tauri.bundle.conf.json`, which builds the inputs first and bundles the files as resources under `gcc-wasm/`; the app prefers them over the checkout.
- Proof: `pnpm nx:pilot run @digi/web:test-compile` compiles the `.dkmod` of `test/c-demo` (its `dkmod-export` target) with `WasmModuleCompiler` in the real compile worker on `dist/gcc-wasm` and compares each device's `.dkm` byte for byte with the native `test/c-demo:pack` output (Vitest project `web-compile`, `apps/web/tests/compile/`).
- Compile: `WasmModuleCompiler` (`packages/workbench-core/src/library/wasm/`) runs the build in a worker of kind `compile` (`compile-worker.ts`) from the files its `WasmSource` names: `gcc-wasm/{cc1,as,ld,nm,objcopy}.wasm`, `gcc-wasm/inputs.bin`, `gcc-wasm/toolchain.json` and `patchkit.wasm`. The site loads the compiler only where those files exist: `pnpm nx:pilot run @digi/web:gcc-wasm-public` copies the toolchain and `inputs.bin` to `apps/web/public/gcc-wasm/` (git-ignored); the Pages workflow runs it before the site build and restores `.nx/cache` for the `gcc-wasm` step, so the toolchain is rebuilt only when its recipe, pins or native toolchain change.

The desktop app keeps the modules the user imports (`.dkmod` and `.dkm`) in one folder, below the app data folder or one chosen under Settings, "Imported modules" (`apps/desktop/src-tauri/src/imported.rs`). The build feature `repo-modules` (on by default: the developer edition) makes Transfer list the repository's modules besides the imported ones; a packaged app builds with `--no-default-features`. The page asks `app_edition` and never a device.

## Module loop

1. Create the module: `mise run module:new -- KIND AUTHOR/NAME [--dir DIR]` (`KIND` is `machine`, `fx` or `tool`). Guide: docs/MODULE-AUTHORING.md.
2. Build it: `mise run module:build -- AUTHOR/NAME [--check]` (`patchkit build`: ColdFire C, assembly and Rust, and SHARC+ with Selache as a library, all in the `patchkit` binary; an object whose sources did not change is skipped). The objects of a content module are build output in the cache `out/cache/dko/<module id>/` (not committed; `core/*` objects stay in their module); `mise run module:pack` and `dk:run` build what is stale themselves, so a module goes from source to `.dkm` in one command. `patchkit dko show FILE` prints what an object holds. `module:check` fails on a stale object.
3. Check it with the module owner's tests: `mise run module:check -- AUTHOR/NAME [--device dt2|dn2]` (machine modules run the conformance suite, then the module's own tests; it prints the packed size by section per device).
4. Run it in the emulator: `mise run dk:run -- fx/NAME --emu`. An emulator must already run (`mise run workbench` or `mise run emu:serve`). It builds, packs, uploads, selects the module, restarts the guest and follows the log.
5. Run it on the device: `mise run dk:run -- fx/NAME --port Digitakt`. The device needs the digikit runtime (version 0.1.0 or newer for the log levels): `mise run patch`, then `mise run patch:preflight` on the image before you flash it.

**A service** (`services/NAME`): `mise run module:new -- service NAME` writes the layout of `sdk/templates/service`: the neutral crate
(`Cargo.toml`, `src/lib.rs`, `records.rs`, `slots.rs`, `tests/records.rs`; add `src/dsp/` when the service has DSP parts) and the service file `dks/` (`module.toml` with
id `core/services/NAME`, `src/lib.rs` with the `service!` call; add `src/hooks.rs` for hook assembler and `src/fw.rs` for firmware calls). It prints the steps that register it
(workspace member, `[[service]]` row and `[records.kinds]` in `sdk/sdk.toml`). `mise run module:check -- service/NAME` runs `patchkit service-check services/NAME`
(the layout of both crates, the id and the role; the `[[hook]]` entries equal to the `service!` hooks per device; assembler only in `dks/src/hooks.rs`; firmware names only under `dks/`;
at most one exported symbol, `dk_module`; no row anchor of `ports/fw` (a `[[data]]` found by the words of a table row) that lists another service in `users`; the kinds argument of the `service!` call equal to `KINDS_NAME`, the list `patchkit gen` writes from the `[records.kinds]` entries of the service in `sdk/sdk.toml`), then the crate's
`rust-tests`. Example, run in the repository root:

```text
$ patchkit service-check services/lfo services/fx
services/lfo: ok
services/fx: ok
```

Log levels: `mise run dk:log -- --port Digitakt level` prints them, `level debug` sets the default, `level --module NAME=trace` sets one module (`NAME=default` clears it), `follow --level L --module NAME` filters the display. Levels are not stored on the card.

After a change to `devices/*.toml` or `sdk/sdk.toml`, run `mise run gen:modules` (`-- --check` lists stale generated files).

Each task takes `-- --help`.

## Boot screens

A boot screen is a script `x.mjs` that exports `ticks` and `draw(ctx, t)` and draws with Canvas 2D (128x64). The agent skill `.agents/skills/digikit-bootscreen/SKILL.md` has the rules.

0. `mise run bootscreen` (no arguments): opens a gallery of `modules/tool/tools/bootscreen/examples/*.mjs` in a browser. Click a tile to zoom it in; Esc closes. Tiles update when any file in the folder changes; `--no-open` skips the browser.
1. `mise run bootscreen -- dev x.mjs`: packs the script and opens a browser preview that reloads when the file changes.
2. `mise run bootscreen -- sheet x.mjs`: writes a contact sheet PNG of up to 24 ticks to `out/bootscreens/` (a way to see the result without a browser).
3. `mise run bootscreen -- put x.mjs [--port Digitakt]`: packs the script and uploads it to `data/tools/bootscreen/x.dkbs` on the device (`wb store put`, verified after the upload).
4. Install the Boot screen module in Transfer and restart the target to load it. Open **Modules → Boot screen** in the Workbench sidebar to choose or drop `.dkbs` files, preview them, then send or delete them on the selected target. The preview starts with Boot screen loaded on its simulated card.

On runtime 0.11.4 with the matching Boot screen module, **Animation** lets you save an uploaded file or restore **Stock**. The choice applies on the next restart. With a project settings overlay active, choose the animation in the device menu.

Use [Retiring idle lane builds](TESTING.md#retiring-idle-lane-builds) to see
which linked worktrees' Cargo output can be discarded without removing the worktrees.
Use [Removing finished lanes](TESTING.md#removing-finished-lanes) (`tools/devtools/lane.sh --prune --dry-run`) to delete lanes that are merged, clean, idle and unused. [Disk hygiene of kept lanes](TESTING.md#disk-hygiene-of-kept-lanes) (`--prune` sweep, `--trim-idle`, stray `target/`) and [Run directories and stores in `out/`](TESTING.md#run-directories-and-stores-in-out) (`clean:runs -- --runs-days N`, `DIGI_SNAPSHOT_MAX_GB`) keep the disk from filling.

## Glyphs

A glyph is a 1-bit pixel icon or animated value glyph kept as a source file under `sdk/glyphs/<set>/`. `mise run glyphs -- check` validates a set, `-- sheet` writes a contact sheet PNG and `-- dev` opens a live preview that reloads when a glyph file changes. Details and the file kinds: [packages/dkglyph/README.md](../packages/dkglyph/README.md). The agent skill `.agents/skills/digikit-glyphs/SKILL.md` has the drawing rules and the loop.

## Fast iteration: runtime, UI and modules

One edit and one look take seconds, not a boot. Iterate on the Digitone II (its boot is about half as long), check the Digitakt II at the end, and finish with the owner's check (`module:check` for a content module, the named Nx device target for a fixture).

### Visible preview

From the repository root after [setup](#setup), with the [DN2 firmware](#firmware-files) available:

```sh
mise run dk:menu       # the real SETTINGS > DIGIKIT menu
mise run dk:ui-demo    # the SDK UI controls fixture
mise run dk:module pluck  # a runtime module: its machine page (a machine) or DIGIKIT MODULES, selected on its card
```

Each command is a preset of `dk:dev` ([TESTING.md](TESTING.md#fast-iteration-dkdev-and-reload)): it builds what changed, starts or reloads a kept DN2 emulator, navigates to SETTINGS > DIGIKIT, and opens a local browser faceplate with its live display and controls (`--no-panel` leaves the browser out). The command prints the exact panel URL. `dk:menu` uses the `emulator` patch set and the DIGIKIT menu of the system package; `dk:ui-demo` adds the `test/ui-demo` content module (a SETTINGS row of its own, `dk_ui_settings_row`) to the card of the same patch set. These two previews automatically use zero DSP, so they have no audio.

`dk:module` accepts a full module id or a unique leaf alias (for example, `pluck`). It packs the module with its DSP, saves its selection for boot, and uses the `emulator` runtime patch set. A machine opens on its source row, anything else in DIGIKIT, MODULES. The DSP mode follows the module closure (a ColdFire-only service runs with zero DSP; machines and effects select the SHARC peer and have audio). Its dependencies must already be provided by that patch set. Add `--device dt2` for Digitakt II (with its firmware available); DN2 is the default.

On each invocation `dk:module` runs the generic `dk:dev` path with `--store 'ID*'`. A second call finds the kept daemon: the same module is reloaded by the runtime itself when its file changed (the new `.dkm` goes on the card and `RELOAD` swaps the module, with no boot), and anything else that changed (another module, the selection, a service) boots. To restore the initial selected card after changing selection live, stop and restart the daemon. `mise run dk:module ID --stop` stops only that module's kept daemons for the chosen device, without packing or opening the browser. A kept daemon also ends itself after 20 minutes with no request.

Keep the command running while using the panel. Ctrl-C stops the Vite browser server; the emulator stays alive for the next reload. Stop it with `mise run dk:dev -- emulator --stop` or `mise run dk:dev -- emulator --store 'test/ui-demo*' --stop`, respectively. For the controls and acceptance test, see the [UI demo README](../tests/fixtures/modules/ui-demo/README.md).

### A module or fixture of your own

`dk:dev` accepts a module ID (including a test fixture) or a device patch set such as `emulator`. It builds and reloads that target, runs a key script and writes screenshots (`shot:NAME` writes `out/runs/devreload/<device>/NAME.png`); it does not open a browser. `--json` prints the report (how the screen was reached, timings, the firmware's view and a frame hash after each step), `--boot` starts from a clean boot, `--watch` rebuilds and reloads on each save until Ctrl-C. Choose `--device dn2` or `--device dt2`, or both as below:

```sh
mise run dk:dev -- AUTHOR/NAME --device dn2 --keys 'shot:main' # your module: on the card, selected, reloaded in place
mise run dk:dev -- AUTHOR/NAME --watch --keys 'shot:main'       # again on each save; Ctrl-C ends the loop and the emulator
mise run dk:dev -- emulator --store 'test/ui-demo*' --device dn2 --keys 'tap:NO,tap:SETTINGS,wait:400,tap:DOWN*9,tap:YES,wait:600,shot:menu'
mise run dk:dev -- emulator --device dn2,dt2 --keys FILE.json   # the workbench's module set of devices/*.toml
mise run dk:dev -- emulator --store 'test/dyn-demo*,synth:HUGE:8000000'  # a card with these modules (* = selected)
mise run dk:dev -- emulator --store 'test/ui-demo*' --stop      # end the kept daemon
cargo test --offline -p dkui-host                               # menu and UI logic on the host, about 1 s
```

For an interactive content module in an already running workbench or emulator, use `mise run dk:run -- AUTHOR/NAME --emu` ([module loop](#module-loop)). Finish with `mise run module:check AUTHOR/NAME`; for the UI fixture, use `pnpm nx:pilot run sdk-ui-zero-tests:test-device`. A preview or screenshot is not an acceptance check.

`dk:dev` builds what changed, brings a daemon it keeps per device and request to the new objects, runs the keys from the main screen and writes the frames its `shot` steps name. How it gets there depends on what changed:

- A content module (machine, effect, tool; also `test/ui-demo`): its `.dkm` goes on the card and the runtime reloads the whole module (`RELOAD`), the same on the emulator and on a device. No boot; a refusal (for example the DSP loader that cannot release the old module) falls back to a boot and the report says so.
- The runtime image, `core/ui` and the digikit menu (daemon method `dev.reload`): only UI-layer modules changed (`core/ui`, modules that require `core/ui`; a change of the menu rebuilds the system package, which boots): it restores the main screen and writes the new code. About 1.5 s. Anything else of the runtime (the Rust runtime, the DSP image): it boots the new image. Cold: DN2 5 s, DT2 10 s; an image booted before: under 1 s (the shared snapshot store).
- A service, a module added or removed, the boot selection or a store file: a boot.

In the workbench (`mise run wb`) the **Reload modules** button (⇧⌘R) builds and reloads the open session: it calls `dev.reload {build: true}`, which builds the stale objects (ColdFire C, assembly, Rust; SHARC+ assembly) of the session's modules in the app, then does the reload above. A C edit takes about 0.25 s to build and 2.5 s to reload (DN2). A compiler error shows in the status line (short) and in full in the red box under the top bar; nothing is swapped. A SHARC+ source builds there too (Selache as a library, about 5 ms for an object); an assembler error or a refused encoding shows the same way. `dk:dev` builds with `patchkit build` in its own step and reloads without `build`.

Build times: the Rust runtime 2.3 s, a C object under 1 s. `uv run python -m tools.emulator.boot_phases --device dn2 --cold` measures where a boot spends its time. Details and timings: [TESTING.md, "Fast iteration"](TESTING.md#fast-iteration-dkdev-and-reload); the daemon methods: [CONTROL.md](CONTROL.md).

**Hardware warning**

- Patched images have run on a Digitakt II (OS 1.17) since 2026-10-18 (docs/findings/47-dt2-device-rungs.md). Flash
  only images that pass `mise run patch:preflight`.
- Never change section 2 (bootstrap), section 4 (updater) or section 8. patchkit refuses.
- Recovery is the bootstrap's STARTUP menu (hold FUNC at power-on, then the stock OS over MIDI DIN); it has not been rehearsed.
- Read `docs/findings/01-container-and-patching.md` before you install anything.

## Target-bound and local operations

Every Workbench operation is one of two kinds.

- **Target-bound** work depends on the selected target and its connection: the device side of Transfer (reading the device, Install, Delete, Restart, Load, Unload), the emulator and remote view, firmware flashing, and the device queries of module pages. It runs in the `target` job group (one job at a time) and uses the session binding, so it ends when the target changes.
- **Local** work never depends on the target, its state or a connection: the library side of Transfer (listing, the repository modules from their manifests, Import, remove (the compile is the install)), local samples and files, and Settings. It runs in the `library` job group (`runLibrary`, `packages/workbench-core/src/transfer/run-library.ts`) or as plain local reads (`readLibrary`), and is never refused by, or queued behind, a target job or a device read.

A job whose group is busy is never dropped silently: a user action waits with a visible "Waiting for X to finish…" line (`waiting-core.ts`) and starts when the group is free. Fix a local operation that a target job blocks by moving it to the `library` group, not by checking the target.

## Agent workflow

Project agents are in `.claude/agents/`: `lane-worker` runs an implementation lane in a named worktree; `coder`, `scout` and `reviewer` override the user-level agents of the same name. `reviewer` is limited to read-only Git by `tools/devtools/restrict_readonly_bash.py`. Every agent returns the report contract of AGENTS.md "Sub-agents and reports" (at most 200 words).

## Repository layout

```
firmware/          stock firmware images you supply (ignored; see firmware/README.md)
apps/              desktop (Tauri) and web shells (browser panel: Astro + Solid)
packages/emulator/ Rust workspace: runtime, ColdFire and SHARC execution, runners
packages/patchkit/ patch toolchain: port lockfiles, linker, apply, verify (CLI and wasm)
packages/*         TypeScript control client and test support
tools/             Python tools, one package per owner (tools/<owner>/, docs/LAYOUT.md)
tests/             pytest suite (native tests live in the crates); see docs/TESTING.md
tests/scenarios/   scripted panel inputs and pinned PCM hashes
modules/           patchkit modules
devices/           device profiles (firmware hashes, panel layout), LED maps, and ports/
docs/              findings, designs, handovers
out/               everything generated locally (ignored): builds, runs, caches, out/sections/<image>, out/snapshots
```

Who owns what, and planned moves: [docs/LAYOUT.md](LAYOUT.md).

## Documentation map

- [docs/FINDINGS.md](FINDINGS.md): the results, one file per topic in
  `docs/findings/`, plus an index of the other result documents.
- [docs/handovers/](handovers/): dated handovers with state and next steps. Read
  the newest to continue the work. Test architecture:
  [2026-12-01](handovers/HANDOVER-2026-12-01-test-architecture.md).
- [docs/design/](design/), [docs/plans/](plans/): designs and plans.
  [docs/archive/](archive/): superseded documents, kept for history.
  [packages/emulator/README.md](../packages/emulator/README.md): crate map and the coupled runner.

Record results in `docs/findings/`, not in handovers. Marks: **[V]** verified here,
**[D]** documented or read once, **[O]** open, **[C]** corrects an earlier claim.

## Limitations

- The DSP does not run in real time yet ([finding 18](findings/18-dsp-performance.md)).
- The browser DSP is slow; the browser host is parked on the branch `wip/browser-host`.
- The control socket is a Unix socket ([docs/design/emulator-control.md](design/emulator-control.md)).
- Some scenario PCM pins need the private ready inputs ([tests/scenarios/README.md](../tests/scenarios/README.md)).

Contributing: [CONTRIBUTING.md](../CONTRIBUTING.md).
