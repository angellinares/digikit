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
- **[D] "Save '<current project name>' before loading", Y/N (real DN2 1.12, hardware report):** LOAD PROJECT and CREATE NEW of a project with unsaved
  changes open this confirm. YES saves the current project, then loads. NO discards the unsaved changes, then loads. There is no cancel. The dialog's text
  is not readable over USB, only its view class. The emulator never showed it because its project was not dirty. **[C]** The earlier flow answered an
  unexpected confirm NO, which on this dialog discards the user's work.
- **SAVE PROJECT (FUNC+SETTINGS) [D]:** a project that has a slot gets the confirm "SAVE ALL PATTERNS AND PROJ SETTINGS? Y/N" (`tests/regression/runtime/project-kit.ts`
  `savePanelProject`); YES saves in the project's own slot (`PROJECT_SAVED` of it). The flow expects the confirm view class here and presses YES.

## PROJECT submenu cursor and the two load confirms [D]

- The PROJECT submenu has three items (LOAD PROJECT, SAVE PROJECT AS, MANAGE PROJECTS) on DN2 1.12 and DT2 1.17 (emulator screens). It remembers its
  cursor between visits and does not wrap in either direction (DOWN on the last item and UP on the first stay). `[project_flow] project_menu_items = 3`.
- The cursor is not readable: a 0x400-byte dump of the submenu view and of the objects it points to showed only animation words (0, 1, 2) that moved with
  timing, and the LOAD and SAVE AS list objects differ only in uninitialised heap words, so the two lists cannot be told apart by PEEK before YES.
- **[C]** The flow pressed UP twice from the remembered cursor. A press lost during the menu animation left the cursor on SAVE AS, and the restore then
  opened SAVE AS (all slots listed, no PROJECT_LOADED). Navigation is now absolute: UP `project_menu_items + 2` times (300 ms apart), then DOWN to the item.
  A wrong item still shows as the name editor after YES on the current slot's row, which `load` turns into NO and an error.
- **[C]** Loading over an unsaved CREATE NEW project (slot byte -1) asks two questions on the emulator, both in view class 0x4020671c: first "SAVE 'NEW PROJECT'
  BEFORE LOADING? Y/N" (YES opens the SAVE AS list for the new project, which was the earlier "returned to the list without loading"; NO continues), then
  "ANY CHANGES WILL BE LOST. PROCEED WITH LOADING? Y/N" (YES loads and shows LOAD OK; NO cancels back to the list). The restore LOAD answers NO, then YES
  (slot byte -1, journal stage created). LOAD over -1 opens the list on the first row, not on CREATE NEW.
- Confirm on hardware when loading over a saved dirty project: "Save '<name>' before loading Y/N" (see above): YES saves and loads, NO discards and loads.

## Menu rows: SETTINGS and the PROJECT submenu cursor (2026-11-29) [D]

Static, from the DT2 1.17 and DN2 1.12 images (not yet read on a device; **not [V]**). Hardware showed that the flow cannot assume a row: on a DT2 with the digikit menu, SETTINGS
opened on its remembered row and YES opened view 0x4021dd98 (a plain `VerticalMenuView`, +8 of the secondary vtable 0x4021dd90: digikit's own menu), not the PROJECT submenu 0x40203b28.

- **[C]** The earlier note "the cursor is not readable" held for the LOAD and SAVE AS lists and the PROJECT submenu only because the dump started at the observer's object, which is the
  View sub-object at Menu + 0x38 (every menu vtable named above has offset_to_top -56). The Menu base starts 0x38 before the object, and the selected row is there.
- **Menu layout (both firmwares, same code in the getters DT2 0x40114a9c, 0x40114ebe, 0x40114bf6 and DN2 0x40116410, 0x40116832, 0x4011656a):** item vector begin at Menu + 4, end at + 8
  (8-byte `shared_ptr<MenuItem>`, the item pointer first), selected row at + 0x10 (signed, -1 none). Views: SETTINGS is `DigisharcSettingsMenu` (DT2 0x40203c74, DN2 0x401ec864), the PROJECT
  submenu `ProjectMenuView` (0x40203b28, 0x401ec718).
- **Labels of SETTINGS rows are text.** The rebuild (DT2 0x400a5b04) adds all nine rows (PROJECT, SONG, PATTERN, MIDI CONFIG, SYSEX DUMP, AUDIO ROUTING, OUTBOX 8, PERSONALIZE, SYSTEM) through
  the item builder 0x40115b90, which wraps the C string in a `std::function` whose heap block holds a copy-on-write string pointer (0x40115896); the MenuItem constructor 0x40115a44 clones it to
  item + 0xc (clone manager 0x4011571e copies the pointer). Path: entry -> item -> u32 at item + 0xc (block) -> u32 at block (string pointer) -> characters, length at pointer - 0xc (as the confirm
  text). digikit's own rows use the same builder (`runtime/platform/ui/src/menu_rows.c`).
- **The PROJECT submenu's labels are not text.** Its constructor (DT2 0x401bb044) calls the MenuItem constructor with label lambdas (invokers 0x401bac48, 0x401bac70, 0x401bac98) that build the string on
  call. Only the row count (3) and the selected row are readable there.
- **In the flow:** `menu-reader.ts` (PEEK of the rows and selected row; `[project_flow."v"] menu` holds the offsets) and `menu-navigator.ts` (closed loop: read, press UP or DOWN, check the selected row
  moved, fail naming the menu and the rows). SETTINGS > PROJECT is selected by the label; the submenu by position from the read cursor after checking its row count. **[O]** The list cursors of LOAD and
  SAVE AS are probably readable the same way (Menu + 0x10 of the list's Menu at object - 0x38); the flow still derives them from the slot table.

## LOAD list cursor [D]/[O]

The cursor row is not readable: a 0x300-byte dump of the list view did not change across cursor moves. It follows from state
instead. The rows are the occupied slots in slot order, then CREATE NEW, and the list opens on the current slot's row.
**[D]** With no slot current (after CREATE NEW) the LOAD list opens on its first row, not on CREATE NEW (emulator screens).

## Consequence for the flow

The flow can check these closed-loop, with no data change:

- that the transport is stopped;
- the current slot (the user's original project);
- which slots are free (the test slot is refused if occupied);
- menu depth, and the list, confirm and name-editor states, so an unexpected confirm stops the flow with no key pressed;
- the save and load results (`PROJECT_SAVED` and `PROJECT_LOADED`).

These are still not observed directly: the exact cursor row (computed from the slot table) and the text of the confirm dialog.

## In the flow (2026-11-29)

The addresses above are the per-firmware tables of `packages/workbench-core/src/data/device-facts/project-flow.toml` (read by `withWorkbenchFacts` in `data/workbench-devices.ts` as `projectFlow`; DN2 1.12 and DT2 1.17). They are Workbench-only facts, kept out of `devices/*.toml` so they don't enter the device-test keys. The DT2 view
classes were confirmed by the emulator rehearsal (`wb module fixture-test ... --project-flow`). Code: `project-state.ts` (PEEK and view reads),
`project-panel.ts` (each key checked by the top view, list rows from the slot table, a confirm on LOAD or CREATE NEW never answered), `test-project.ts` (preflight,
journal, restore). The top view is read from the observer's live snapshot (`DkSession.viewObserver`), not from `VIEW_CHANGED`.

- **Unit identity [D]:** INFO has no serial number, uid or card id. The journal holds `image <image_id> card <sectors>` and the occupied slots with their
  names; a pending restore needs the same image and card and every recorded project still in its slot under its name. Two cloned cards with the same
  project names are not told apart.
- **No blind answers:** a confirm view on LOAD or CREATE NEW (or in `toMain`) stops the flow at once, presses nothing and reports "The device is asking:
  <operation, with slot number and name> — resolve it on the device." NO is sent only where it means cancel: SAVE AS onto an occupied slot, which the slot table
  already prevents (kept as defence).
- **Clean state both ways:** the flow saves the current project to its own slot (SAVE PROJECT, `PROJECT_SAVED(N)`, slot table still lists N under the same name)
  as a user-approved step ("Save project N (name) now") before CREATE NEW, and re-saves the test project to its own slot before the original is loaded again, so a
  manual load gets no "Save before loading" question. Projects are named by slot number and name everywhere.
- **Restore on USB (hardware, DN2 1.12):** the first hardware run waited for the user to load project 26 by hand. Now Workbench loads it with the same panel code as the
  emulator rehearsal: the test project is re-saved, the list opens on the current slot, each key is checked against the expected view, and
  `PROJECT_LOADED(original)` plus the current slot byte are verified. A confirm or an unexpected view presses nothing and falls back to the manual prompt (15 minutes,
  cancellable).
- **[O]** A machine module that stages a sample pool (`digikit/shot`) cannot run the project flow yet: the flow's card carries `digikit/remote`, whose STATE
  (0x3e) collides with the command that `test/track-select` uses for the pool (0x3e), so the pool add answers 3 bytes.

## Dialog text and list kind (2026-11-29) [D]

Read by PEEK in the emulator rehearsal (`wb module fixture-test ... --project-flow`), then used by `project-panel.ts`. Device-file keys: `confirm_text`, `list_kind`.
**Not [V]:** a second check against image bytes (the Ghidra decompilation of the ConfirmWindow and ProjectManager list builder) is still needed.

- **ConfirmWindow** (DN2 class 0x4020671c, DT2 0x4021cd50): the observer's object address is the window. Line 1 is a pointer at object + 0x50 and line 2 at + 0x54 (old copy-on-write
  `std::string`: the member points straight to the characters, the length is the u32 at pointer - 0xc), each at most 0x50 characters; the line count is at + 0x58. The two lines wrap one sentence.
  DN2 1.12 read: "SAVE ALL PATTERNS AND" / "PROJ SETTINGS? Y/N" (SAVE PROJECT); "SAVE 'NEW PROJECT'" / "BEFORE LOADING? Y/N"; "ANY CHANGES WILL BE LOST." / "PROCEED WITH LOADING? Y/N".
- **Project list kind:** one byte at the observer's object + 0x538 (the ProjectManager + 0x570 of the static finding, so the observer's address is the +0x38 subobject): 0 in LOAD, 1 in SAVE AS (DN2 1.12).
  The list opens with the wrong kind when the PROJECT submenu cursor was lost: the flow now checks the byte before any YES.
- **Flow rule:** a confirm is answered only when its text matches the step: loading over the run's own new project answers "SAVE '...' BEFORE LOADING" NO and "ANY CHANGES WILL BE LOST" YES (and
  only while the slot byte reads -1, since the first text also appears over a saved project, where NO discards the user's changes); SAVE PROJECT answers "SAVE ALL PATTERNS" YES. Any other text presses
  nothing, and the error quotes it.
