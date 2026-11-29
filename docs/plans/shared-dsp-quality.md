# Shared DSP quality for CLI and Workbench

Pilot the Workbench audition with ASCEND. Use Pluck for offline parity where a machine case covers a separate path. [ASCEND and Workbench DSP workspace PR](https://github.com/ElekLabs/digikit/pull/787)

## Selected-target audition and report

- Reuse `TargetOps` and `bindSession()` in Workbench. Run one audition workload through the bound `DkSession`, using its existing waits and runtime events for control. Bind each run to its starting target so a later selection cannot redirect playback, capture, or report updates.
- Promote the capture contract from `tools/devtools/reference_capture.ts` to a shared interface. It opens a capture, waits for readiness, runs the same playback callback, then closes capture and returns stereo PCM with its sample rate and source metadata. Connect emulator master PCM through `pcm.tap` and use the existing `dkaudio::Recorder` library for USB capture on the native host. Use the same measurement, plot, playback, and WAV export path for both sources. If the target lacks capture support, surface the reason before playback.
- Use one ASCEND dry/wet audition with a prepared setup and a bounded playback window. Report capture source, firmware, route, and measured values. Reuse the DSP page's audio comparisons and PixiJS charts. Selecting a module opens its matching report or shows the module header and an empty state. Restore this selection from a saved session. Keep raw measurements available next to readable values and units.
- Keep the offline rig callable independently. It measures the module in isolation. The selected-target audition measures the firmware-routed output and supplies recordings for listening.

## Shared native offline runner

- Trace `wb module quality` through `tools/devtools/wb_audio.mjs` and `packages/sharc-rig-kit/src/`. Pilot the smallest native library boundary that both CLI and Tauri can call directly. Reuse Patchkit for linking and the existing device-keyed core loader where the SHARC-only runner currently links `sharc-gen`. Prove this seam with ASCEND and Pluck before sizing the rest of the migration.
- Preserve the CLI entry point, saved reports, failure status and portable JSON, Markdown and HTML exports. Keep existing case semantics, assertion tolerances, and deterministic PCM pins. Make the CLI and Tauri thin adapters for the same library.

## Verification

- Unit-test orchestration with fake sessions, fake capture sources and clocks. Cover readiness before playback, event-driven waits, target changes, cleanup on failure, and the same report and measurement code receiving PCM from either adapter. Use synthetic audio fixtures for DSP calculations and fake hosts for the module selector, including delayed reports and restored sessions.
- Test real boundaries narrowly. Exercise the common capture contract against the protocol and USB adapter seams with controlled inputs. Compare the native offline runner with the existing ASCEND and Pluck rig results. Let lower-level tests carry those cases instead of repeating them in Workbench.
- Run one end-to-end ASCEND audition on the emulator. Repeat the same case on a physical device when USB capture is available and record the hardware proof separately. Compare meaningful measurements with tolerances and listen to the clips. The existing module-owned Nx rig suite continues to cover deterministic DSP behavior.

The selected-target audition is primarily wiring around existing control and capture paths. Timebox one focused session for that pilot. Estimate the native offline runner after checking the generated-core seam and the amount of TypeScript rig logic it needs to move.
