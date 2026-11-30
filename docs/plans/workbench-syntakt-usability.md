# Workbench follow-up from the Syntakt emulator run

This tracks desktop feedback and recovery separately from the peer audio transport. The original run used Syntakt 1.42 and a preview SYX. Recheck these reports on the normal emulator recipe before treating them as current defects.

| What happened | Follow-up | Done when |
| --- | --- | --- |
| `Core only / Package missing / No modules loaded` appeared while Workbench was waiting for the runtime to answer. | Give package setup its own visible waiting, completed, and failed states. | During a normal cold load it is clear when Workbench is still working and what action is available if setup fails. |
| The default Debug install failed, and **Add debug module** appeared to do nothing until the log showed `UPLOAD cmd=0x22 status=-60 card_writes=0`. | Surface the failed step and the device reply beside the action. Keep the full transaction in the log. | A failure names the module, says whether a restart happened, and gives an actionable next step. A successful upload distinguishes “on card” from “active.” |
| Device-menu clicks looked lost or frozen, and the log sometimes stopped answering before reporting a restart. | Separate transport/boot state from front-panel input acknowledgment. Measure emulator progress and click-to-frame delay before attributing it to key mapping. | A user can distinguish a click the firmware ignored, a pending restart, and a stalled emulator without searching the debug log. |
| Leaving MODULES did not visibly ask to apply a change, and a ticked module was mistaken for an active machine. | Show which selection is staged, which modules loaded, and whether a restart is needed. | The user knows whether a change was saved and can tell what loaded or failed after restart. |
| An older preview SYX, normal Emulator reload, and Firmware-to-emulator flash looked like interchangeable ways to enable SHOT. | Explain the two image paths where users choose them. | Emulator load clearly means the stock SYX with the emulator recipe. Firmware-to-emulator flash clearly means a test of the hardware image and updater. Neither implies that SHOT was installed. |
| Transfer's Samples tab for this device targets numbered stock slots, while SHOT's picker lists files in the digikit sample store. | Offer an explicit destination for module samples and explain which picker sees it. Keep the stock slot route unchanged. | A fresh WAV can be sent to the module sample store in Workbench and picked in SHOT without having to use a command-line store operation. |

See the [peer machine plan](syntakt-peer-machines.md) for playback acceptance and physical-device work.

## Clean-card check on the default recipe

The native emulator booted the stock SYX with the default peer adapter and rows. macOS automation could not attach to the desktop window, so the checks below used the running desktop emulator through the local Workbench Transfer command, not the Workbench buttons.

- The documented package setup verified and activated the system package. A clean Transfer install then reported Debug and Remote loaded after restart.
- The next Transfer run verified the sample and module uploads, but its restart reported all three modules missing. INFO was in safe mode and the OLED said **2 FAILED BOOTS**. Restarting again from the prompt still loaded nothing. Recovery feedback should show that the files are already on the card, which selection is saved, and how to wait for the stability interval before trying another restart.
- On a second fresh card with only the system package seeded, one Transfer restart loaded Debug, Remote, and SHOT. The firmware picker started with an empty slot, saw the newly uploaded file, and published all 24,000 frames to the peer. A native trig started the renderer once. The converter's 440 Hz band measured −8.20 dBFS for SHOT versus −40.58 dBFS for stock.
- After visiting the chooser, Transfer's live unload returned `E_RELOAD_MENUS` (`-84`). The runtime deliberately refuses to unload a module that built menus. Transfer should translate this into an instruction to deselect the module and restart.
- Selecting only Debug and Remote and restarting released the lane without removing SHOT's file. After the main screen returned, the stock capture matched the initial −17.45 dBFS peak. No SHOT note start was recorded after the restart.

## Desktop retest with an unlocked Mac

On a blank private card, normal desktop boot of the stock Syntakt SYX verified the system package and automatically loaded Debug and Remote. Transfer initially sat at “Reading…” and recorded `test/stock-pool did not build for st`, but later showed the library. The fixture error did not prevent a verified install of SHOT and its dependencies.

The desktop Samples tab uploaded and verified the synthetic WAV as numbered stock slot 1. The Syntakt OLED then asked for a reboot. This is not an upload to the digikit sample store that SHOT reads.

Transfer's Restart reported success with Debug and Remote loaded. On returning to Emulator, Workbench's OLED still displayed “SAMPLES ARE BEING TRANSFERRED. PLEASE REBOOT WHEN DONE.” The same emulator's live framebuffer already showed the main screen. Desktop faceplate clicks did reach the guest and opened Settings, so the old bitmap was not evidence of lost input.

On the tested branch, the native MODULES menu staged SHOT and offered “APPLY 1 CHANGE? NO RESTART.” Live application returned “NOT APPLIED / NO SERVICE” even though Transfer had put the module and its dependencies on the card. The next prompt confirmed that the saved selection could be applied by restarting. Main already has a live-service-discovery change absent from this build; retest this symptom after syncing before adding a second fix.

Accepting “Restart to apply” loaded SHOT alongside Debug and Remote. Desktop faceplate clicks opened SHOT's native sample chooser, but slot 00 was still empty and the digikit sample-store listing contained zero entries. The WAV verified in Transfer is therefore not available to SHOT through the normal desktop upload path. The separate store-upload test above proves playback once the WAV is put in the right store.
