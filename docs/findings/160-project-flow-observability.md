# Project-flow state over USB with digikit/debug and digikit/remote

The question: can the target-test project flow (create a test project, save it, restore the user's project) check each step over
USB (SysEx only, no framebuffer)? It reads state with `digikit/debug` (PEEK 0x21, the `ui.view` observer's `VIEW_CHANGED`) and
presses keys with `digikit/remote`.

Marks: **[D]** measured once on the emulator (DN2 1.12; DT2 1.17 in a first pass only); **[O]** open. Nothing here is [V]: the
addresses still need a second check against image bytes. Spike logs: `out/runs/spike-views/{dn2,dt2}/steps.txt` and
`out/runs/spike-views2/dn2/steps.txt` (not committed).

## PEEK reads [D]

All of these lie inside the `[digikit] peek` ranges of the device files (DN2 0x40000000 to 0x466c0000, DT2 0x40000000 to
0x47e30000), so no device-file change is needed. The ranges were checked against the device files, not against the module's
range code.

| State | DN2 1.12 | DT2 1.17 | Layout and evidence |
| --- | --- | --- | --- |
| Transport | u32 0x42c5b918 and 0x42c5b994 | 0x43164f94 and 0x43165010 | Finding 147. Read 0,0 at idle, 1,1 after PLAY, 0,0 after STOP. The paused state 2 that finding 147 gives after one STOP was not seen. |
| Current project slot | byte 0x405ce899 | 0x4099d5c5 | Finding 110. Read −1 on a fresh card, 0 and 1 after saves, and −1 after CREATE NEW. |
| Slot table | MmcFs pointer at u32 0x44648940 | 0x44f37100 | The table is at MmcFs + 0x10: 129 entries of 0x1c bytes. Byte 0 is the occupied flag, and +8 holds the name (16 bytes, latin1). Found from the ProjectManager list builder (DN2 0x4009a7e2 calls FUN_4012d802 per slot; DT2 0x400a0644 calls FUN_4012ef2e). LOAD lists exactly the flagged slots. Reads matched the saved slots on both devices. |

**[O]** A stock-saved slot without a `.dkp` has not been read. The flag is the firmware's own list source, so it should show.

## Views (`VIEW_CHANGED`, DN2) [D]

`VIEW_CHANGED` fired on every transition, including pops, and none were missed in the runs.

| View | Class |
| --- | --- |
| Main | 0x402008e8 |
| SETTINGS | 0x401ec864 |
| PROJECT submenu | 0x401ec718 |
| LOAD and SAVE AS lists (same class) | 0x401ec284 |
| Name editor | 0x40206f78 |
| Confirm dialog | 0x4020671c (a ConfirmWindow, by analogy with DT2's `confirm_vptr` 0x4021cd50) |
| Load and create progress | 0x4020734c, then 0x40207294 (DT2 0x4021d980, `progress_vptr`, and 0x4021d8c8) |

- In SAVE AS, an empty slot opens the name editor directly. An occupied slot other than the current one opens the confirm dialog
  first, and YES there continues to the name editor. The current project's own slot skips the confirm (DT2 code at 0x400a3434).
- Cursor moves within a list emit no `VIEW_CHANGED`.
- Turning an encoder (an unsaved change) produced no confirm on LOAD.
- **[O]** In LOAD with no current slot (after CREATE NEW), YES on a row opened the confirm dialog. YES on that dialog returned to
  the list without loading. Its text and meaning are unknown.

## LOAD list cursor [D]/[O]

The cursor row is not readable: a 0x300-byte dump of the list view did not change across cursor moves. It follows from state
instead. The rows are the occupied slots in slot order, then CREATE NEW, and the list opens on the current slot's row.
**[O]** Where the list opens when no slot is current.

## Consequence for the flow

The flow can check these closed-loop, with no data change:

- that the transport is stopped;
- the current slot (the user's original project);
- which slots are free (the test slot is refused if occupied);
- menu depth, and the list, confirm and name-editor states, so an unexpected confirm is answered NO;
- the save and load results (`PROJECT_SAVED` and `PROJECT_LOADED`).

These are still not observed directly: the exact cursor row (computed from the slot table) and the text of the confirm dialog.

## In the flow (2026-11-29)

The addresses above are the device files' `[project_flow."<version>"]` tables (`packages/devices` `projectFlow`; DN2 1.12 and DT2 1.17). The DT2 view
classes were confirmed by the emulator rehearsal (`wb module fixture-test ... --project-flow`). Code: `project-state.ts` (PEEK and view reads),
`project-panel.ts` (each key checked by the top view, list rows from the slot table, an unexpected confirm answered NO), `test-project.ts` (preflight,
journal, restore). The top view is read from the observer's live snapshot (`DkSession.viewObserver`), not from `VIEW_CHANGED`.

- **Unit identity [D]:** INFO has no serial number, uid or card id. The journal holds `image <image_id> card <sectors>` and the occupied slots with their
  names; a pending restore needs the same image and card and every recorded project still in its slot under its name. Two cloned cards with the same
  project names are not told apart.
- **Restore on USB:** Workbench asks the user to load the original project and waits for `PROJECT_LOADED(original)` and the current slot byte (15 minutes,
  cancellable). The emulator rehearsal loads it with the panel code and answers the one "unsaved changes" confirm of a disposable test project with YES.
- **[O]** A machine module that stages a sample pool (`digikit/shot`) cannot run the project flow yet: the flow's card carries `digikit/remote`, whose STATE
  (0x3e) collides with the command that `test/track-select` uses for the pool (0x3e), so the pool add answers 3 bytes.
